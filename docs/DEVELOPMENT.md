# Development and verification

Run commands from the repository root. The runtime is a [single userscript](../chatgpt-reference-menu.user.js) with no external package dependencies.

## Automated checks

Node.js 20.15+ (or 22.2+) is required.

```sh
node --check chatgpt-reference-menu.user.js
node --test chatgpt-reference-menu.test.cjs
```

The test suite (214 tests) uses mocked IndexedDB, `fetch`, authentication, DOM/React fibers, and navigation to cover search, user/account isolation, catalog collection and invalidation, cache commits and expiry, reconnect recovery, download scheduling, chat resume, hover previews, `@`-mention overlays, fast selection, and localization.

## Local mock page

The [fixture](../fixtures/reference-menu.html) blocks external service requests. Chat-scoped execution requires a `/c/<id>` URL; opening `/fixtures/reference-menu.html` directly does not exercise the full workflow.

With Python 3 installed, run the following from the repository root. It copies only the userscript and fixture into a temporary directory and serves chat-shaped paths on localhost.

```sh
python3 - <<'PYTHON'
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
import shutil

project = Path.cwd()
source = project / 'chatgpt-reference-menu.user.js'
fixture = project / 'fixtures/reference-menu.html'
assert source.is_file() and fixture.is_file(), 'Run from the project root'
with TemporaryDirectory(prefix='reference-menu-fixture-') as directory:
    root = Path(directory)
    shutil.copyfile(source, root / source.name)
    html = fixture.read_text().replace('../chatgpt-reference-menu.user.js', '/chatgpt-reference-menu.user.js')
    for chat in ('fixture-cache', 'fixture-other'):
        target = root / 'c' / chat
        target.mkdir(parents=True)
        (target / 'index.html').write_text(html)
    handler = partial(SimpleHTTPRequestHandler, directory=directory)
    print('http://127.0.0.1:8765/c/fixture-cache/?counts=1&fail=1', flush=True)
    ThreadingHTTPServer(('127.0.0.1', 8765), handler).serve_forever()
PYTHON
```

Open the printed URL in a browser. Supported query parameters:

| Parameter | Purpose |
| --- | --- |
| `counts=1&fail=1` | Use isolated sample image keys and simulate two failed references |
| `shape=wide`, `shape=tall`, `shape=square` | Change the sample image proportions |
| `hold=1` | Hold catalog responses to check cancellation and restart |
| `lang=de`, `lang=zh-TW`, etc. | Set the userscript UI language; fixture controls remain in Korean |

Use the `#outside-focus` input on the mock page to check focus behavior: Shift+Tab from the search field should keep the list open, while clicking outside closes it and leaves focus there. Stop the server with Ctrl+C to remove the temporary directory.

## Repository files

Track source, regression tests, the fixture, Greasy Fork listing files, and public documentation. `.gitignore` excludes dependencies, test output, local caches/settings, logs, temporary files, private keys, and browser diagnostics. Review changes for personal information and credentials before publishing.
