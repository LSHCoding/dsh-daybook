# Third-party notices

daybook includes or adapts material from the projects below. Each is used under its own license, reproduced at the end.

## DeepSeek Harness

- Used for: the theme variables in `src/app/renderer/styles/dsh-theme.css` (extracted from `@deepseek-ai/dsh-client-ui-theme`), the Client module wrapper format, the settings controls and styles adapted through dsh-promptx, and the lint configuration copied from the official repository.
- Source: <https://github.com/deepseek-ai/deepseek-harness>
- License: MIT, Copyright (c) 2026 DeepSeek

## dsh-promptx

- Used for: the project scaffolding, the Electron runtime manager (`src/companion/runtime.ts`), the companion launch and supervision code (`src/companion/`), the NDJSON and JSON-RPC channel (`src/shared/ndjson.ts`, `src/shared/rpc.ts`), the model streaming, failure classification and model-name lookup used for reviews and plans (`src/llm/`, from its prompt-rewrite service), the web routes, status store and appearance sync (`src/web/`), the global shortcut handling and macOS system-shortcut detection, the companion window placement, preferences and preload bridge, the config page (`src/client/`), the Markdown editor with its Chinese input method handling, list continuation, input conversions and slash menu (`src/app/renderer/editor/`), and the tag color hashing and palette (`src/shared/tag-colors.ts`). Files that adapt its code say so in their header.
- Source: same maintainer as daybook
- License: MIT, Copyright (c) 2026 Shuai Ling

## dsh-quorfloat

- Used for (through dsh-promptx): the design of the companion channel and the macOS focus hand-back approach.
- Source: <https://github.com/Azetus/dsh-quorfloat>
- License: MIT, Copyright (c) 2026 Azetus

## dsh-codex-pets

- Used for (through dsh-promptx): the approach to downloading the Electron runtime on first launch and pinning its checksums in source, and long-polling between the dsh page and the Host.
- Source: <https://github.com/jusong/dsh-codex-pets>
- License: MIT, Copyright (c) 2026 jusong

## dsh-plugin-template

- Used for: the tsdown configuration that builds the Host and the Client module (`tsdown.config.ts`).
- Source: <https://github.com/kun2-5code/dsh-plugin-template>
- License: MIT, Copyright (c) 2026 dsh-plugin-template authors

## Bundled in the companion app

`lib/app/renderer/renderer.js` bundles React, ReactDOM and scheduler under the MIT license. Copyright (c) Facebook, Inc. and its affiliates.

It also bundles the following packages under the MIT license:

| Packages | Copyright notice |
| --- | --- |
| CodeMirror commands 6.11.1, language 6.13.1, state 6.7.6, view 6.43.15 | Copyright (C) 2018-2021 by Marijn Haverbeke <marijn@haverbeke.berlin> and others |
| Lezer common 1.5.7, highlight 1.2.5, lr 1.4.14 | Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others |
| Lezer markdown 1.8.1 | Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin> and others |
| @marijn/find-cluster-break 1.0.4 | Copyright (C) 2024 by Marijn Haverbeke <marijn@haverbeke.berlin> |
| crelt 1.0.7 | Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin> |
| style-mod 4.1.5 | Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others |
| w3c-keyname 2.2.8 | Copyright (C) 2016 by Marijn Haverbeke <marijn@haverbeke.berlin> and others |

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
