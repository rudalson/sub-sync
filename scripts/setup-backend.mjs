import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'backend')
const installed = process.argv.includes('--app-data')
const configRoot = process.env.APPDATA ?? process.env.XDG_CONFIG_HOME
if (installed && !configRoot) throw new Error('앱 데이터 폴더를 찾을 수 없습니다. APPDATA 또는 XDG_CONFIG_HOME을 확인해 주세요.')
const backend = installed ? join(configRoot, 'dev.subsync.editor', 'backend') : source
mkdirSync(backend, { recursive: true })
if (installed) {
  for (const file of ['transcribe.py', 'rumble_transcribe.py', 'sentence_boundary.py', 'requirements.txt']) copyFileSync(join(source, file), join(backend, file))
}
const venv = join(backend, '.venv')
const python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

if (!existsSync(python)) {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-m', 'venv', venv], { stdio: 'inherit' })
}
// On Windows/Linux, PyPI ships CPU-only torch wheels (or newer CPU versions that shadow --extra-index-url).
// Install CUDA-enabled torch directly from the PyTorch wheel index before resolving requirements.txt.
if (process.platform === 'win32' || process.platform === 'linux') {
  let hasCudaTorch = false
  try {
    const out = execFileSync(python, ['-c', 'import torch; print("+cu" in torch.__version__)'], { encoding: 'utf8' }).trim()
    hasCudaTorch = out === 'True'
  } catch {
    hasCudaTorch = false
  }
  if (!hasCudaTorch) {
    try {
      execFileSync(python, ['-m', 'pip', 'uninstall', '-y', 'torch'], { stdio: 'inherit' })
    } catch {
      // ignore if torch is not installed yet
    }
    const cudaIndex = process.env.SUB_SYNC_TORCH_INDEX_URL || 'https://download.pytorch.org/whl/cu128'
    execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--index-url', cudaIndex, 'torch'], {
      stdio: 'inherit'
    })
  }
}
execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', join(backend, 'requirements.txt')], {
  stdio: 'inherit'
})
