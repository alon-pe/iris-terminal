# Third-party notices

## InterSystems ObjectScript extension for VS Code

The debugger of IRIS Terminal Bridge is built on the debug adapter of the InterSystems ObjectScript extension
(https://github.com/intersystems-community/vscode-objectscript, `src/debug`):

- `src/debug/dbgp.ts` and `src/debug/xdebugConnection.ts` are copies of its files with small changes (a protocol trace
  hook, commands by variable name, pending commands rejected when the connection closes).
- `src/debug/irisDebugSession.ts` follows the flow of its `debugSession.ts` (connect, launch, breakpoints, call stack,
  variables, stepping).

License of the InterSystems ObjectScript extension:

```
MIT License

Original work Copyright (c) 2018 doublefint
Modified work Copyright 2018 Dmitry Maslennikov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Libraries shipped in the extension package

- `@vscode/debugadapter`, `@vscode/debugprotocol` - MIT License, Microsoft Corporation
- `ws` - MIT License, Einar Otto Stangvik and contributors
- `@xmldom/xmldom` - MIT License, the xmldom maintainers

Each library's own license file is inside its folder under `node_modules`.
