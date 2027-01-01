// @vitest-environment jsdom
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { CorpusTriageDialog } from "../../src/client/onboarding/corpus-triage/CorpusTriageDialog.tsx";
import {
  resolveCompilerOverlay,
  resolveReactTypePaths,
  resolveTsc,
  resolveTypeRoots,
} from "../../scripts/toolchain.mjs";

afterEach(() => cleanup());

describe("P2-2 CorpusTriageDialogProps frozen required signature and legacy runtime compatibility", () => {
  it("rejects missing open and missing onClose in the real TypeScript checker while staying assignable to GuideDialogComponent", () => {
    const tscInfo = resolveTsc();
    expect(tscInfo).not.toBeNull();
    const require = createRequire(import.meta.url);
    const ts = require(join(tscInfo!.root, "node_modules", "typescript")) as typeof import("typescript");
    const overlay = resolveCompilerOverlay({
      typeRoots: resolveTypeRoots(),
      reactTypes: resolveReactTypePaths(),
    });
    expect(overlay.ok).toBe(true);
    const parsed = ts.parseJsonConfigFileContent(
      overlay.config!,
      ts.sys,
      join(process.cwd(), ".tmp"),
      undefined,
      join(process.cwd(), ".tmp", "tsconfig.typecheck.json"),
    );
    const virtualFile = resolve("src/client/onboarding/corpus-triage/__r2_virtual_props_probe.ts");
    const sourceText = [
      'import type { GuideDialogComponent } from "../guide-defaults/contract.ts";',
      'import { CorpusTriageDialog, type CorpusTriageDialogProps } from "./CorpusTriageDialog.tsx";',
      'const productionLike: GuideDialogComponent = CorpusTriageDialog;',
      'const validProps: CorpusTriageDialogProps = { open: true, onClose: () => {} };',
      'const missingOpen: CorpusTriageDialogProps = { onClose: () => {} };',
      'const missingOnClose: CorpusTriageDialogProps = { open: true };',
      'void productionLike; void validProps; void missingOpen; void missingOnClose;',
    ].join("\n");

    const host = ts.createCompilerHost(parsed.options, true);
    const defaultFileExists = host.fileExists.bind(host);
    const defaultReadFile = host.readFile.bind(host);
    const defaultGetSourceFile = host.getSourceFile.bind(host);
    host.fileExists = (fileName) => resolve(fileName) === virtualFile || defaultFileExists(fileName);
    host.readFile = (fileName) => resolve(fileName) === virtualFile ? sourceText : defaultReadFile(fileName);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
      resolve(fileName) === virtualFile
        ? ts.createSourceFile(fileName, sourceText, languageVersion, true, ts.ScriptKind.TS)
        : defaultGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);

    const program = ts.createProgram({ rootNames: [virtualFile], options: { ...parsed.options, noEmit: true }, host });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const localDiagnostics = diagnostics.filter((d) => d.file && resolve(d.file.fileName) === virtualFile);
    expect(diagnostics.filter((d) => !d.file || resolve(d.file.fileName) !== virtualFile).map((d) => d.messageText)).toEqual([]);
    expect(localDiagnostics.map((d) => d.code)).toEqual([2741, 2741]);
    expect(localDiagnostics.map((d) => d.file!.getLineAndCharacterOfPosition(d.start!).line + 1)).toEqual([5, 6]);
    expect(localDiagnostics.map((d) => String(d.messageText))).toEqual([
      expect.stringContaining("'open'"),
      expect.stringContaining("'onClose'"),
    ]);
  }, 60_000);

  it("preserves runtime fallback for an old JS caller omitting onClose (the existing out-of-scope test call shape)", () => {
    const legacyComponent = CorpusTriageDialog as unknown as (props: { open: boolean }) => ReactElement | null;
    const { container } = render(createElement(legacyComponent, { open: false }));
    expect(container.firstChild).toBeNull();
  });
});
