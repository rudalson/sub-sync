"""Rumble-2-Flash + Qwen3-ForcedAligner-0.6B transcription worker.

Uses Reson8/Rumble-2-Flash for multilingual speech recognition and
Qwen/Qwen3-ForcedAligner-0.6B-hf for precise word-level timestamps,
with Silero VAD chunking so long videos stream smoothly within modest VRAM.
"""

from __future__ import annotations

import gc
import math
import unicodedata
from collections import Counter
from typing import Callable

import numpy as np

RUMBLE_MODEL_ID = "Reson8/Rumble-2-Flash"
ALIGNER_MODEL_ID = "Qwen/Qwen3-ForcedAligner-0.6B-hf"
RUMBLE_MODEL_ALIASES = frozenset({"rumble-2-flash", "reson8/rumble-2-flash"})

SAMPLE_RATE = 16000
MAX_CHUNK_SECONDS = 25.0
MAX_MERGE_GAP_SECONDS = 1.5
CHUNK_PAD_SECONDS = 0.15

# Matches transformers' Qwen3ASRProcessor language mapping (ISO 639-1/3 -> English name).
LANGUAGE_CODE_TO_NAME: dict[str, str] = {
    "af": "Afrikaans",
    "ar": "Arabic",
    "bn": "Bengali",
    "bs": "Bosnian",
    "ca": "Catalan",
    "ceb": "Cebuano",
    "cs": "Czech",
    "da": "Danish",
    "de": "German",
    "el": "Greek",
    "en": "English",
    "es": "Spanish",
    "eu": "Basque",
    "fa": "Persian",
    "fi": "Finnish",
    "fil": "Filipino",
    "fr": "French",
    "hi": "Hindi",
    "hr": "Croatian",
    "hu": "Hungarian",
    "id": "Indonesian",
    "is": "Icelandic",
    "it": "Italian",
    "ja": "Japanese",
    "ko": "Korean",
    "lt": "Lithuanian",
    "lv": "Latvian",
    "mk": "Macedonian",
    "ms": "Malay",
    "mt": "Maltese",
    "nb": "Norwegian",
    "nl": "Dutch",
    "pl": "Polish",
    "pt": "Portuguese",
    "ro": "Romanian",
    "ru": "Russian",
    "sq": "Albanian",
    "sr": "Serbian",
    "sv": "Swedish",
    "th": "Thai",
    "tr": "Turkish",
    "uk": "Ukrainian",
    "vi": "Vietnamese",
    "yue": "Cantonese",
    "zh": "Chinese",
}

LANGUAGE_NAME_TO_CODE: dict[str, str] = {
    name.lower(): code for code, name in LANGUAGE_CODE_TO_NAME.items()
}

FORCED_ALIGNER_LANGUAGES = frozenset({
    "Chinese",
    "English",
    "Cantonese",
    "French",
    "German",
    "Italian",
    "Japanese",
    "Korean",
    "Portuguese",
    "Russian",
    "Spanish",
})


def is_rumble_model(model: str) -> bool:
    return model.strip().lower() in RUMBLE_MODEL_ALIASES


def language_to_name(language: str | None) -> str | None:
    if not language or language == "auto":
        return None
    low = language.strip().lower()
    if low in LANGUAGE_CODE_TO_NAME:
        return LANGUAGE_CODE_TO_NAME[low]
    if low in LANGUAGE_NAME_TO_CODE:
        return LANGUAGE_CODE_TO_NAME[LANGUAGE_NAME_TO_CODE[low]]
    return language.strip()


def language_to_code(language: str | None, fallback: str = "en") -> str:
    if not language:
        return fallback
    low = language.strip().lower()
    if low in LANGUAGE_CODE_TO_NAME:
        return low
    if low in LANGUAGE_NAME_TO_CODE:
        return LANGUAGE_NAME_TO_CODE[low]
    return low or fallback


def _is_cjk_char(ch: str) -> bool:
    cp = ord(ch)
    return (
        (0x4E00 <= cp <= 0x9FFF)
        or (0x3400 <= cp <= 0x4DBF)
        or (0x20000 <= cp <= 0x2A6DF)
        or (0x2A700 <= cp <= 0x2B73F)
        or (0x2B740 <= cp <= 0x2B81F)
        or (0x2B820 <= cp <= 0x2CEAF)
        or (0xF900 <= cp <= 0xFAFF)
        or (0x2F800 <= cp <= 0x2FA1F)
    )


def _is_kept_char(ch: str) -> bool:
    if ch == "'":
        return True
    cat = unicodedata.category(ch)
    return cat.startswith("L") or cat.startswith("N") or _is_cjk_char(ch)


def _split_piece_default(piece: str) -> list[str]:
    """Splits one display piece into Qwen3-ForcedAligner clean tokens (CJK chars individually, other kept chars grouped)."""
    tokens: list[str] = []
    buf: list[str] = []

    def flush():
        if buf:
            tokens.append("".join(buf))
            buf.clear()

    for ch in piece:
        if _is_cjk_char(ch):
            flush()
            tokens.append(ch)
        elif ch.isspace():
            flush()
        elif _is_kept_char(ch):
            buf.append(ch)
    flush()
    return tokens


def _has_cjk_without_spaces(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    cjk_count = sum(1 for ch in stripped if _is_cjk_char(ch) or (0x3040 <= ord(ch) <= 0x30FF))
    space_count = sum(1 for ch in stripped if ch.isspace())
    return cjk_count >= 4 and space_count < max(1, len(stripped) // 12)


def prepare_alignment_units(
    transcript: str,
    language_name: str | None = None,
    korean_tokenizer: Callable[[str], list[str]] | None = None,
) -> tuple[list[str], list[tuple[str, int, int]]]:
    """Splits transcript into aligner sub-tokens while preserving exact display tokens (including punctuation).

    Returns:
        flat_align_tokens: Tokens fed to Qwen3-ForcedAligner.
        display_groups: List of (display_text, start_align_idx, end_align_idx) where
                        `start_align_idx < end_align_idx` maps into `flat_align_tokens`.
                        Standalone punctuation tokens are attached to their neighbour so no text is lost.
    """
    text = transcript.strip()
    if not text:
        return [], []

    if _has_cjk_without_spaces(text):
        # For space-less Chinese/Japanese text, group trailing punctuation with the preceding character/word.
        raw_pieces: list[str] = []
        buf: list[str] = []
        for ch in text:
            if _is_cjk_char(ch) or (0x3040 <= ord(ch) <= 0x30FF):
                if buf:
                    raw_pieces.append("".join(buf))
                    buf.clear()
                raw_pieces.append(ch)
            elif ch.isspace():
                if buf:
                    raw_pieces.append("".join(buf))
                    buf.clear()
            elif _is_kept_char(ch):
                buf.append(ch)
            else:
                if buf:
                    buf.append(ch)
                elif raw_pieces:
                    raw_pieces[-1] += ch
                else:
                    buf.append(ch)
        if buf:
            raw_pieces.append("".join(buf))
    else:
        raw_pieces = text.split()

    flat_tokens: list[str] = []
    groups: list[tuple[str, int, int]] = []
    pending_prefix = ""
    is_korean = (language_name or "").lower() == "korean"

    for piece in raw_pieces:
        if is_korean and korean_tokenizer is not None:
            raw_subs = korean_tokenizer(piece)
            subs = [s for raw in raw_subs for s in _split_piece_default(raw)]
        else:
            subs = _split_piece_default(piece)

        if not subs:
            if groups:
                prev_text, s_idx, e_idx = groups[-1]
                groups[-1] = (f"{prev_text} {piece}", s_idx, e_idx)
            else:
                pending_prefix = f"{pending_prefix} {piece}".strip()
            continue

        display = f"{pending_prefix} {piece}".strip() if pending_prefix else piece
        pending_prefix = ""
        start_idx = len(flat_tokens)
        flat_tokens.extend(subs)
        groups.append((display, start_idx, len(flat_tokens)))

    if pending_prefix and groups:
        prev_text, s_idx, e_idx = groups[-1]
        groups[-1] = (f"{prev_text} {pending_prefix}", s_idx, e_idx)

    return flat_tokens, groups


def restore_words_from_alignment(
    display_groups: list[tuple[str, int, int]],
    aligned_items: list[dict],
    chunk_start: float,
    chunk_end: float,
    word_probs: list[float | None] | None = None,
) -> list[dict]:
    """Maps aligner sub-token timestamps back onto the original punctuated display words."""
    if not display_groups or not aligned_items:
        return []

    words: list[dict] = []
    prev_start = chunk_start
    total_aligned = len(aligned_items)

    for idx, (text, s_idx, e_idx) in enumerate(display_groups):
        if s_idx >= total_aligned:
            break
        clamped_end_idx = min(e_idx - 1, total_aligned - 1)
        rel_start = float(aligned_items[s_idx]["start_time"])
        rel_end = float(aligned_items[clamped_end_idx]["end_time"])

        start = max(prev_start, min(chunk_end, chunk_start + max(0.0, rel_start)))
        end = max(start, min(chunk_end, chunk_start + max(0.0, rel_end)))
        prev_start = start

        entry: dict = {
            "text": text,
            "start": round(start, 3),
            "end": round(end, 3),
        }
        if word_probs is not None and idx < len(word_probs) and word_probs[idx] is not None:
            entry["prob"] = round(max(0.0, min(1.0, float(word_probs[idx]))), 3)
        words.append(entry)

    return words


def fallback_proportional_words(
    display_groups: list[tuple[str, int, int]],
    chunk_start: float,
    chunk_end: float,
    word_probs: list[float | None] | None = None,
) -> list[dict]:
    """Character-proportional timestamp fallback when a language cannot be force-aligned."""
    if not display_groups:
        return []
    duration = max(0.0, chunk_end - chunk_start)
    weights = [max(1, len(text)) for text, _, _ in display_groups]
    total = sum(weights)
    cursor = chunk_start
    words: list[dict] = []
    for idx, ((text, _, _), weight) in enumerate(zip(display_groups, weights)):
        span = duration * (weight / total)
        start = cursor
        end = chunk_end if idx == len(display_groups) - 1 else min(chunk_end, cursor + span)
        cursor = end
        entry: dict = {
            "text": text,
            "start": round(start, 3),
            "end": round(max(start, end), 3),
        }
        if word_probs is not None and idx < len(word_probs) and word_probs[idx] is not None:
            entry["prob"] = round(max(0.0, min(1.0, float(word_probs[idx]))), 3)
        words.append(entry)
    return words


def _split_long_segment(
    audio: np.ndarray,
    start: int,
    end: int,
    max_samples: int,
    sample_rate: int = SAMPLE_RATE,
) -> list[tuple[int, int]]:
    """Splits a single long speech segment near a low-energy dip so words aren't cut mid-syllable."""
    pieces: list[tuple[int, int]] = []
    cur = start
    win = max(1, int(0.02 * sample_rate))  # 20 ms RMS window

    while end - cur > max_samples:
        search_lo = cur + int(max_samples * 0.6)
        search_hi = min(end, cur + max_samples)
        segment = audio[search_lo:search_hi]
        if len(segment) >= win * 2:
            # Compute non-overlapping 20 ms RMS windows and pick the quietest point.
            n_frames = len(segment) // win
            frames = segment[: n_frames * win].reshape(n_frames, win)
            energies = np.mean(frames * frames, axis=1)
            best_frame = int(np.argmin(energies))
            cut = search_lo + best_frame * win + win // 2
        else:
            cut = search_hi
        if cut <= cur:
            cut = search_hi
        pieces.append((cur, cut))
        cur = cut

    if end > cur:
        pieces.append((cur, end))
    return pieces


def build_speech_chunks(
    audio: np.ndarray,
    speech_segments: list[dict],
    sample_rate: int = SAMPLE_RATE,
    max_chunk_seconds: float = MAX_CHUNK_SECONDS,
    max_merge_gap_seconds: float = MAX_MERGE_GAP_SECONDS,
    pad_seconds: float = CHUNK_PAD_SECONDS,
) -> list[tuple[int, int]]:
    """Groups Silero VAD speech segments into bounded, non-overlapping chunks with safe edge padding."""
    total_samples = len(audio)
    if total_samples == 0 or not speech_segments:
        return []

    max_samples = int(max_chunk_seconds * sample_rate)
    max_gap_samples = int(max_merge_gap_seconds * sample_rate)
    pad_samples = int(pad_seconds * sample_rate)

    normalized: list[tuple[int, int]] = []
    for seg in speech_segments:
        s = max(0, int(seg["start"]))
        e = min(total_samples, int(seg["end"]))
        if e <= s:
            continue
        if e - s > max_samples:
            normalized.extend(_split_long_segment(audio, s, e, max_samples, sample_rate))
        else:
            normalized.append((s, e))

    if not normalized:
        return []

    merged: list[list[int]] = [[normalized[0][0], normalized[0][1]]]
    for s, e in normalized[1:]:
        prev_s, prev_e = merged[-1]
        if s - prev_e <= max_gap_samples and e - prev_s <= max_samples:
            merged[-1][1] = max(prev_e, e)
        else:
            merged.append([s, e])

    # Add symmetric edge padding without ever overlapping neighbouring chunks.
    padded: list[tuple[int, int]] = []
    for i, (s, e) in enumerate(merged):
        left_limit = 0 if i == 0 else (merged[i - 1][1] + s) // 2
        right_limit = total_samples if i == len(merged) - 1 else (e + merged[i + 1][0]) // 2
        ps = max(left_limit, s - pad_samples)
        pe = min(right_limit, e + pad_samples)
        if pe > ps:
            padded.append((ps, pe))

    return padded


def _token_probs_to_word_probs(
    tokenizer,
    token_ids: list[int],
    token_probs: list[float],
    display_groups: list[tuple[str, int, int]],
) -> list[float | None]:
    """Maps generated BPE token probabilities onto display words via character offsets."""
    if not token_ids or not token_probs or not display_groups:
        return []

    # Drop everything up to and including the `<asr_text>` marker if present in auto-detect mode.
    decoded_pieces: list[str] = []
    special_ids = set(getattr(tokenizer, "all_special_ids", []) or [])
    pieces_with_probs: list[tuple[str, float]] = []
    full_raw = ""
    for tid, prob in zip(token_ids, token_probs):
        piece = tokenizer.decode([tid], skip_special_tokens=False, clean_up_tokenization_spaces=False)
        full_raw += piece
        if tid in special_ids:
            continue
        decoded_pieces.append(piece)
        pieces_with_probs.append((piece, prob))

    marker = "<asr_text>"
    if marker in full_raw:
        # Rebuild starting strictly after `<asr_text>`.
        acc = ""
        after_marker = False
        filtered: list[tuple[str, float]] = []
        for tid, prob in zip(token_ids, token_probs):
            piece = tokenizer.decode([tid], skip_special_tokens=False, clean_up_tokenization_spaces=False)
            if not after_marker:
                acc += piece
                if marker in acc:
                    after_marker = True
                    tail = acc.split(marker, 1)[1]
                    if tail and tid not in special_ids:
                        filtered.append((tail, prob))
            else:
                if tid not in special_ids:
                    filtered.append((piece, prob))
        pieces_with_probs = filtered

    if not pieces_with_probs:
        return []

    char_probs: list[float] = []
    full_text_parts: list[str] = []
    for piece, prob in pieces_with_probs:
        full_text_parts.append(piece)
        char_probs.extend([prob] * len(piece))
    full_text = "".join(full_text_parts)

    result: list[float | None] = []
    cursor = 0
    for display_text, _, _ in display_groups:
        pos = full_text.find(display_text, cursor)
        if pos == -1:
            result.append(None)
            continue
        end_pos = pos + len(display_text)
        slice_probs = [p for p in char_probs[pos:end_pos] if p > 0]
        if slice_probs:
            # Geometric mean matches Whisper's word probability aggregation.
            geo = math.exp(sum(math.log(max(p, 1e-12)) for p in slice_probs) / len(slice_probs))
            result.append(geo)
        else:
            result.append(None)
        cursor = end_pos

    return result


def _is_oom(error: Exception) -> bool:
    text = str(error).lower()
    return "out of memory" in text or "cudaerrormemoryallocation" in text


def _select_dtype(torch_mod, device: str):
    if device == "cuda":
        if torch_mod.cuda.is_bf16_supported():
            return torch_mod.bfloat16, "bfloat16"
        return torch_mod.float16, "float16"
    return torch_mod.float32, "float32"


def _make_korean_tokenizer():
    try:
        from soynlp.tokenizer import LTokenizer

        return LTokenizer().tokenize
    except Exception:
        return None


def _transcribe_chunk(
    torch_mod,
    asr_processor,
    asr_model,
    chunk_audio: np.ndarray,
    forced_language_name: str | None,
):
    """Runs Rumble-2-Flash on one 16 kHz mono float32 chunk and returns (text, detected_lang_name, token_ids, token_probs)."""
    req_kwargs: dict = {"audio": chunk_audio}
    if forced_language_name:
        req_kwargs["language"] = forced_language_name

    inputs = asr_processor.apply_transcription_request(**req_kwargs)
    inputs = inputs.to(asr_model.device, dtype=asr_model.dtype)

    # Cap max_new_tokens proportionally to chunk length to prevent runaway repetition loops.
    chunk_secs = len(chunk_audio) / SAMPLE_RATE
    max_new_tokens = max(128, min(1024, int(chunk_secs * 16) + 64))

    with torch_mod.inference_mode():
        output = asr_model.generate(
            **inputs,
            max_new_tokens=max_new_tokens,
            return_dict_in_generate=True,
            output_scores=True,
        )

    prompt_len = inputs["input_ids"].shape[-1]
    generated = output.sequences[:, prompt_len:]
    token_ids = generated[0].tolist()

    token_probs: list[float] = []
    if output.scores:
        for step_logits, tid in zip(output.scores, token_ids):
            probs = torch_mod.softmax(step_logits[0].float(), dim=-1)
            token_probs.append(float(probs[tid].item()))

    if forced_language_name:
        text = asr_processor.decode(generated, return_format="transcription_only")[0]
        detected_lang = forced_language_name
    else:
        parsed = asr_processor.decode(generated, return_format="parsed")[0]
        text = parsed.get("transcription") or ""
        detected_lang = parsed.get("language")

    return text.strip(), detected_lang, token_ids, token_probs


def _align_chunk(
    torch_mod,
    aligner_processor,
    aligner_model,
    chunk_audio: np.ndarray,
    flat_tokens: list[str],
    display_groups: list[tuple[str, int, int]],
    chunk_start: float,
    chunk_end: float,
    word_probs: list[float | None],
) -> list[dict]:
    """Runs Qwen3-ForcedAligner-0.6B on one chunk and restores original display punctuation."""
    if not flat_tokens or not display_groups:
        return []

    from transformers.audio_utils import make_audio_chat_template_content

    content = [make_audio_chat_template_content(chunk_audio)]
    content.extend({"type": "text", "text": token} for token in flat_tokens)
    conversations = [[{"role": "user", "content": content}]]

    aligner_inputs = aligner_processor.apply_chat_template(
        conversations,
        tokenize=True,
        return_dict=True,
    )
    aligner_inputs = aligner_inputs.to(aligner_model.device, dtype=aligner_model.dtype)

    with torch_mod.inference_mode():
        outputs = aligner_model(**aligner_inputs)

    aligned_items = aligner_processor.decode_forced_alignment(
        logits=outputs.logits,
        input_ids=aligner_inputs["input_ids"],
        word_lists=[flat_tokens],
        timestamp_token_id=aligner_model.config.timestamp_token_id,
    )[0]

    return restore_words_from_alignment(
        display_groups=display_groups,
        aligned_items=aligned_items,
        chunk_start=chunk_start,
        chunk_end=chunk_end,
        word_probs=word_probs,
    )


def run_rumble(args, device: str, emit: Callable[..., None]) -> None:
    """Runs Rumble-2-Flash + Qwen3-ForcedAligner-0.6B-hf and emits standard transcribe.py JSONL events."""
    import torch
    import transformers
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    from transformers import AutoModelForMultimodalLM, AutoModelForTokenClassification, AutoProcessor

    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA를 사용할 수 없습니다 (PyTorch CUDA 미지원 또는 GPU 없음).")

    dtype, compute_type = _select_dtype(torch, device)

    emit(type="status", message="오디오 불러오는 중 (VAD)", device=device)
    audio = decode_audio(args.input, sampling_rate=SAMPLE_RATE)
    audio_duration = len(audio) / SAMPLE_RATE

    speech_segments = get_speech_timestamps(
        audio,
        vad_options=VadOptions(min_silence_duration_ms=500),
        sampling_rate=SAMPLE_RATE,
    )
    speech_duration = sum(seg["end"] - seg["start"] for seg in speech_segments) / SAMPLE_RATE
    chunks = build_speech_chunks(audio, speech_segments, sample_rate=SAMPLE_RATE)

    forced_lang_name = language_to_name(args.language)
    fallback_lang_code = "en" if args.language == "auto" else language_to_code(args.language)

    if not chunks:
        emit(type="progress", seconds=audio_duration, duration=audio_duration)
        emit(
            type="done",
            engine="rumble-2-flash",
            language=fallback_lang_code,
            device=device,
            model=args.model,
            computeType=compute_type,
            languageProbability=None,
            audioDuration=round(audio_duration, 3),
            speechDuration=round(speech_duration, 3),
            vadFilter=True,
            engineVersion=getattr(transformers, "__version__", None),
        )
        return

    ko_tokenizer = _make_korean_tokenizer()

    emit(type="status", message=f"모델 불러오는 중 ({RUMBLE_MODEL_ID}, {device})", device=device)
    asr_processor = AutoProcessor.from_pretrained(RUMBLE_MODEL_ID)
    asr_model = AutoModelForMultimodalLM.from_pretrained(RUMBLE_MODEL_ID, dtype=dtype).to(device).eval()

    # Load aligner alongside ASR; if GPU VRAM is too tight, fall back to a clean two-pass run.
    aligner_processor = None
    aligner_model = None
    two_pass = False
    try:
        emit(type="status", message=f"정렬 모델 불러오는 중 ({ALIGNER_MODEL_ID}, {device})", device=device)
        aligner_processor = AutoProcessor.from_pretrained(ALIGNER_MODEL_ID)
        aligner_model = AutoModelForTokenClassification.from_pretrained(ALIGNER_MODEL_ID, dtype=dtype).to(device).eval()
    except Exception as error:  # noqa: BLE001
        if device == "cuda" and _is_oom(error):
            two_pass = True
            aligner_processor = None
            aligner_model = None
            gc.collect()
            torch.cuda.empty_cache()
        else:
            raise

    lang_weights: Counter[str] = Counter()
    emit(type="progress", seconds=0, duration=audio_duration)

    if not two_pass:
        emit(type="status", message="음성 인식 및 정렬 중", device=device)
        for idx, (s_sample, e_sample) in enumerate(chunks):
            chunk_audio = audio[s_sample:e_sample]
            chunk_start = s_sample / SAMPLE_RATE
            chunk_end = e_sample / SAMPLE_RATE

            text, detected_lang, token_ids, token_probs = _transcribe_chunk(
                torch, asr_processor, asr_model, chunk_audio, forced_lang_name
            )
            if detected_lang:
                lang_weights[detected_lang] += chunk_end - chunk_start

            if text:
                effective_lang = forced_lang_name or detected_lang
                flat_tokens, display_groups = prepare_alignment_units(
                    text, language_name=effective_lang, korean_tokenizer=ko_tokenizer
                )
                word_probs = _token_probs_to_word_probs(
                    asr_processor.tokenizer, token_ids, token_probs, display_groups
                )
                if flat_tokens:
                    try:
                        words = _align_chunk(
                            torch,
                            aligner_processor,
                            aligner_model,
                            chunk_audio,
                            flat_tokens,
                            display_groups,
                            chunk_start,
                            chunk_end,
                            word_probs,
                        )
                    except Exception as error:  # noqa: BLE001
                        if device == "cuda" and _is_oom(error):
                            # Free the aligner and finish remaining chunks via two-pass.
                            del aligner_model
                            aligner_model = None
                            gc.collect()
                            torch.cuda.empty_cache()
                            two_pass = True
                            remaining_chunks = chunks[idx:]
                            break
                        words = fallback_proportional_words(display_groups, chunk_start, chunk_end, word_probs)
                    if words:
                        emit(type="segment", words=words)

            emit(type="progress", seconds=chunk_end, duration=audio_duration)

    if two_pass:
        # Either aligner couldn't fit at load time or hit OOM mid-run.
        work_chunks = remaining_chunks if "remaining_chunks" in locals() else chunks
        emit(type="status", message="VRAM 절약 모드: 음성 인식 중", device=device)
        staged: list[tuple[int, int, str, str | None, list[int], list[float]]] = []
        for s_sample, e_sample in work_chunks:
            chunk_audio = audio[s_sample:e_sample]
            chunk_start = s_sample / SAMPLE_RATE
            chunk_end = e_sample / SAMPLE_RATE
            text, detected_lang, token_ids, token_probs = _transcribe_chunk(
                torch, asr_processor, asr_model, chunk_audio, forced_lang_name
            )
            if detected_lang:
                lang_weights[detected_lang] += chunk_end - chunk_start
            staged.append((s_sample, e_sample, text, detected_lang, token_ids, token_probs))
            emit(type="progress", seconds=chunk_end * 0.6, duration=audio_duration)

        asr_tokenizer = asr_processor.tokenizer
        del asr_model
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

        emit(type="status", message=f"정렬 모델 불러오는 중 ({ALIGNER_MODEL_ID}, {device})", device=device)
        aligner_processor = AutoProcessor.from_pretrained(ALIGNER_MODEL_ID)
        aligner_model = AutoModelForTokenClassification.from_pretrained(ALIGNER_MODEL_ID, dtype=dtype).to(device).eval()

        emit(type="status", message="정밀 타임스탬프 정렬 중", device=device)
        for s_sample, e_sample, text, detected_lang, token_ids, token_probs in staged:
            chunk_audio = audio[s_sample:e_sample]
            chunk_start = s_sample / SAMPLE_RATE
            chunk_end = e_sample / SAMPLE_RATE
            if text:
                effective_lang = forced_lang_name or detected_lang
                flat_tokens, display_groups = prepare_alignment_units(
                    text, language_name=effective_lang, korean_tokenizer=ko_tokenizer
                )
                word_probs = _token_probs_to_word_probs(
                    asr_tokenizer, token_ids, token_probs, display_groups
                )
                if flat_tokens:
                    try:
                        words = _align_chunk(
                            torch,
                            aligner_processor,
                            aligner_model,
                            chunk_audio,
                            flat_tokens,
                            display_groups,
                            chunk_start,
                            chunk_end,
                            word_probs,
                        )
                    except Exception:  # noqa: BLE001
                        words = fallback_proportional_words(display_groups, chunk_start, chunk_end, word_probs)
                    if words:
                        emit(type="segment", words=words)
            emit(type="progress", seconds=audio_duration * 0.6 + chunk_end * 0.4, duration=audio_duration)

    if forced_lang_name:
        final_lang_code = language_to_code(forced_lang_name, fallback_lang_code)
    elif lang_weights:
        final_lang_code = language_to_code(lang_weights.most_common(1)[0][0], fallback_lang_code)
    else:
        final_lang_code = fallback_lang_code

    emit(type="progress", seconds=audio_duration, duration=audio_duration)
    emit(
        type="done",
        engine="rumble-2-flash",
        language=final_lang_code,
        device=device,
        model=args.model,
        computeType=compute_type,
        languageProbability=None,
        audioDuration=round(audio_duration, 3),
        speechDuration=round(speech_duration, 3),
        vadFilter=True,
        engineVersion=getattr(transformers, "__version__", None),
    )
