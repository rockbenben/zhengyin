import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const workflow = readFileSync(join(import.meta.dirname, '../../..', '.github/workflows/release.yml'), 'utf8')
  .replace(/\r\n/g, '\n');
const step = workflow.match(/      - name: 建\/复用草稿并上传\n        shell: bash\n        run: \|\n((?: {10}[^\n]*\n)+)/)?.[1];
if (!step) throw new Error('Could not find draft upload step');
const script = step.replace(/^ {10}/gm, '');

// Use Git Bash on Windows rather than the WSL launcher.
const bash = process.platform === 'win32'
  ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../..', 'bin', 'bash.exe')
  : 'bash';

const handwritten = '## 本次更新\n\n- 中文手写说明，包含音标与标点。\n';
const fakeGh = `
gh() {
  [[ "$1" = release && "$3" = "$TAG" && "$4" = -R && "$5" = "$REPO" ]] || return 10
  printf '%s\\n' "$2" >> calls
  case "$2" in
    view)
      case "$SCENARIO" in
        missing|create_failed) return 1 ;;
        published) printf 'false\\n' ;;
        unknown) printf 'null\\n' ;;
        *) printf 'true\\n' ;;
      esac
      ;;
    create)
      [[ "$SCENARIO" = missing ]] || return 9
      [[ " $* " == *" --draft "* && " $* " == *" --verify-tag "* && " $* " == *" --generate-notes "* ]] || return 11
      while [[ "$#" -gt 0 && "$1" != --notes ]]; do shift; done
      [[ "$#" -ge 2 && "$2" == *SHA256SUMS* ]] || return 12
      printf '%s\\n' "$2" > saved-body
      ;;
    upload)
      [[ " $* " == *" dist/fixture.exe "* && " $* " == *" --clobber "* ]] || return 13
      [[ "$SCENARIO" != upload_failed ]] || return 14
      ;;
    *) return 15 ;;
  esac
}
`;

it.each([
  { scenario: 'draft', calls: 'view\nupload\n', status: 0 },
  { scenario: 'missing', calls: 'view\ncreate\nupload\n', status: 0 },
  { scenario: 'published', calls: 'view\n', status: 1 },
  { scenario: 'unknown', calls: 'view\n', status: 1 },
  { scenario: 'create_failed', calls: 'view\ncreate\n', status: 9 },
  { scenario: 'upload_failed', calls: 'view\nupload\n', status: 14 },
])('draft upload step $scenario without repository notes', ({ scenario, calls, status }) => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-release-test-'));
  try {
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'fixture.exe'), 'test');
    writeFileSync(join(root, 'saved-body'), handwritten);
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-s'], {
      cwd: root, input: fakeGh + script, encoding: 'utf8',
      env: { ...process.env, TAG: 'v1.2.3', REPO: 'example/desktop', SCENARIO: scenario },
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(status);
    expect(readFileSync(join(root, 'calls'), 'utf8')).toBe(calls);
    const body = readFileSync(join(root, 'saved-body'), 'utf8');
    if (scenario === 'missing') expect(body).toContain('SHA256SUMS');
    else expect(body).toBe(handwritten);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
