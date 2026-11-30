"""Unit tests for Rumble-2-Flash chunking, punctuation-preserving alignment, and language helpers."""

import unittest

import numpy as np

from rumble_transcribe import (
    SAMPLE_RATE,
    build_speech_chunks,
    fallback_proportional_words,
    is_rumble_model,
    language_to_code,
    language_to_name,
    prepare_alignment_units,
    restore_words_from_alignment,
)


class RumbleTranscribeHelpersTest(unittest.TestCase):
    def test_model_aliases(self):
        self.assertTrue(is_rumble_model("rumble-2-flash"))
        self.assertTrue(is_rumble_model("Reson8/Rumble-2-Flash"))
        self.assertTrue(is_rumble_model("  RUMBLE-2-FLASH "))
        self.assertFalse(is_rumble_model("large-v3"))
        self.assertFalse(is_rumble_model("large-v3-turbo"))

    def test_language_conversions(self):
        self.assertEqual(language_to_name("en"), "English")
        self.assertEqual(language_to_name("ko"), "Korean")
        self.assertIsNone(language_to_name("auto"))
        self.assertEqual(language_to_code("English"), "en")
        self.assertEqual(language_to_code("Korean"), "ko")
        self.assertEqual(language_to_code(None, fallback="ko"), "ko")

    def test_prepare_and_restore_preserves_english_punctuation_and_contractions(self):
        transcript = "Hello, world! It's 2026 — great."
        flat, groups = prepare_alignment_units(transcript, language_name="English")
        self.assertEqual(flat, ["Hello", "world", "It's", "2026", "great"])
        self.assertEqual([g[0] for g in groups], ["Hello,", "world!", "It's", "2026 —", "great."])

        aligned = [
            {"text": "Hello", "start_time": 0.1, "end_time": 0.4},
            {"text": "world", "start_time": 0.45, "end_time": 0.8},
            {"text": "It's", "start_time": 0.9, "end_time": 1.1},
            {"text": "2026", "start_time": 1.15, "end_time": 1.6},
            {"text": "great", "start_time": 1.7, "end_time": 2.0},
        ]
        words = restore_words_from_alignment(groups, aligned, chunk_start=10.0, chunk_end=12.5, word_probs=[0.95, 0.9, 0.85, 0.8, 0.99])
        self.assertEqual(
            words,
            [
                {"text": "Hello,", "start": 10.1, "end": 10.4, "prob": 0.95},
                {"text": "world!", "start": 10.45, "end": 10.8, "prob": 0.9},
                {"text": "It's", "start": 10.9, "end": 11.1, "prob": 0.85},
                {"text": "2026 —", "start": 11.15, "end": 11.6, "prob": 0.8},
                {"text": "great.", "start": 11.7, "end": 12.0, "prob": 0.99},
            ],
        )

    def test_prepare_and_restore_korean_merges_subtokens_per_word(self):
        # Simulate a Korean tokenizer splitting one eojeol into stem + suffix.
        def fake_ko_tokenizer(token: str) -> list[str]:
            if token.startswith("날씨가"):
                return ["날씨", "가"]
            return [token]

        flat, groups = prepare_alignment_units("안녕하세요, 날씨가 좋습니다.", language_name="Korean", korean_tokenizer=fake_ko_tokenizer)
        self.assertEqual(flat, ["안녕하세요", "날씨", "가", "좋습니다"])
        self.assertEqual(groups, [("안녕하세요,", 0, 1), ("날씨가", 1, 3), ("좋습니다.", 3, 4)])

        aligned = [
            {"text": "안녕하세요", "start_time": 0.0, "end_time": 0.64},
            {"text": "날씨", "start_time": 0.72, "end_time": 1.04},
            {"text": "가", "start_time": 1.04, "end_time": 1.2},
            {"text": "좋습니다", "start_time": 1.28, "end_time": 1.84},
        ]
        words = restore_words_from_alignment(groups, aligned, chunk_start=2.0, chunk_end=4.0)
        self.assertEqual(
            words,
            [
                {"text": "안녕하세요,", "start": 2.0, "end": 2.64},
                {"text": "날씨가", "start": 2.72, "end": 3.2},
                {"text": "좋습니다.", "start": 3.28, "end": 3.84},
            ],
        )

    def test_fallback_proportional_words_covers_chunk_monotonically(self):
        _, groups = prepare_alignment_units("one two three", language_name="Dutch")
        words = fallback_proportional_words(groups, chunk_start=5.0, chunk_end=8.0)
        self.assertEqual(len(words), 3)
        self.assertEqual(words[0]["start"], 5.0)
        self.assertEqual(words[-1]["end"], 8.0)
        for prev, curr in zip(words, words[1:]):
            self.assertLessEqual(prev["end"], curr["start"] + 1e-6)

    def test_build_speech_chunks_merges_and_splits_without_overlap(self):
        audio = np.ones(SAMPLE_RATE * 60, dtype=np.float32) * 0.2
        # Place a quiet dip at 20s inside a 35s continuous speech segment.
        audio[SAMPLE_RATE * 20 : SAMPLE_RATE * 20 + SAMPLE_RATE // 2] = 0.0

        segments = [
            {"start": SAMPLE_RATE * 1, "end": SAMPLE_RATE * 3},
            {"start": SAMPLE_RATE * 4, "end": SAMPLE_RATE * 6},
            {"start": SAMPLE_RATE * 10, "end": SAMPLE_RATE * 45},
        ]
        chunks = build_speech_chunks(audio, segments, max_chunk_seconds=25.0, max_merge_gap_seconds=1.5, pad_seconds=0.15)
        self.assertGreaterEqual(len(chunks), 3)
        # First two segments (gap = 1s <= 1.5s) merge into one chunk.
        self.assertLessEqual(chunks[0][0], SAMPLE_RATE * 1)
        self.assertGreaterEqual(chunks[0][1], SAMPLE_RATE * 6)
        # Every chunk must stay within max_chunk_seconds + padding and never overlap.
        for prev, curr in zip(chunks, chunks[1:]):
            self.assertLessEqual(prev[1], curr[0])
        # The split of [10s, 45s] should land near the quiet dip at 20s? 10 + 0.6*25 = 25s -> search is [25s, 35s].
        for s, e in chunks:
            self.assertLessEqual((e - s) / SAMPLE_RATE, 25.5)


if __name__ == "__main__":
    unittest.main()
