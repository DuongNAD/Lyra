import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const SCRIPTS_DIR = import.meta.dirname

test('LD13-12: e2e-vision-ipc.mjs không hardcode hậu tố .exe và không đặt LIVA_SERVER_PORT mặc định 8097', () => {
  const src = fs.readFileSync(path.join(SCRIPTS_DIR, 'e2e-vision-ipc.mjs'), 'utf8')
  assert.match(
    src,
    /process\.platform\s*===\s*['"]win32['"]/,
    'tên binary phải chọn theo process.platform thay vì hardcode .exe',
  )
  assert.doesNotMatch(
    src,
    /LIVA_SERVER_PORT:\s*lay\('--port'\)\s*\|\|\s*'8097'/,
    'không gán biến môi trường chết LIVA_SERVER_PORT=8097 khi không truyền --port',
  )
})

test('LD13-12: stage-cuda-redist.mjs kiểm cả kích thước lẫn mtime và giữ đồng bộ mtime sau copy', () => {
  const src = fs.readFileSync(path.join(SCRIPTS_DIR, 'stage-cuda-redist.mjs'), 'utf8')
  assert.match(
    src,
    /mtimeMs/,
    'stage-cuda-redist.mjs phải đối chiếu mtimeMs bên cạnh size để tránh giữ bản DLL cũ cùng kích thước',
  )
  assert.match(
    src,
    /utimesSync/,
    'stage-cuda-redist.mjs phải bảo toàn atime/mtime sau copyFileSync để lần build sau không chép thừa 643 MB',
  )
})
