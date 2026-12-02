# Office format owner

## Reading and format detection

`document_read` serves PDF and Office in new Runs. Office provides a directory and feature summary
in `overview`, compact anchored text and worksheet grids in `text`, detailed object rows in
`structure`, and rendered pages in `page-image`. A call returns the requested representation.
Office text includes Word numbering and review marks, formatted worksheet values with formula and
cache information, and slide objects and notes. `position` selects a section, sheet-qualified range,
or object. Text pagination follows output size and `nextRead` stays on the same retained material.
Frozen Runs keep their original `document_read`, `office_read`, and `office_render` contracts.
See the [reading projection](projection.ts) and [Office tool declarations](../../../../extension-builtins/src/office-tools.ts).

Content-based detection identifies Word, Excel, and PowerPoint OOXML variants from the main part's
content type. DOC, XLS, PPT, XLSB, RTF, and ODF inputs use an OOXML copy made by an engine.
The Thread material store reuses that copy across Host restarts by source, content hash, and
engine version. Anchors refer to the converted copy. Encrypted OOXML produces a password-required
result. See [format detection](formats.ts) for the exact set.

## Editing and review

`OfficePackage` prefers Word paragraph IDs, worksheet addresses, and PowerPoint shape IDs for
anchors. Position-based anchors require the revision that produced them. A stable anchor,
worksheet address, or section and matching text can resolve against the current revision. A group
of edits uses one starting revision and commits conditionally through the Source's file owner.
Package-only edits preserve unrelated parts. Recovery retains the original bytes and the write
receipt.

`office_write` can create from a blank document or use an admitted file, attachment, or snapshot as
the base. For a legacy source, use `create` to write an OOXML copy and `office_export` to convert to a
separate destination. The output extension determines whether VBA is retained.

For a legacy file with VBA, the reading snapshot uses a macro-enabled intermediate when the
engine preserves the linked project. A new copy made directly from the source requests its final
macro-enabled format, with the corresponding macro-enabled document as an intermediate when
needed for template output. A pinned base keeps its observed revision. A reading conversion
that omits VBA records that fact, and a later macro-preserving write asks for the original source.
Legacy conversion cache entries distinguish macro-enabled and macro-free outputs.

Word supports per-edit text revisions and comments. Revision resolution applies by author or
document object and covers formatting, table changes, paragraph marks, and both ends of a tracked
move. Worksheet edits support A1 formula fill, range clearing, and appending to structured tables.
Formula fill reports unsupported references, including structured, 3D, and external references.
PowerPoint copies charts, embedded workbooks, and notes as separate parts. Chart edits update both
the series cache and its embedded workbook. A single-plot chart can grow or shrink its series.
A combination chart keeps its plot assignments. The [Office protocol](../../../../protocol/src/office.ts)
defines the exact operations.

The object comparison feeds the write summary, chat cards, and Recovery. The write result reports
the committed revision, new object anchors, formula cache invalidations, and relevant facts about
signatures, VBA, and open-file markers. The tool output reader pages through larger changes.
Recovery caches rendered page comparisons by file content and engine version.

## Engines

`renderer.ts` runs candidates through the Host's managed process owner. In automatic mode the
Windows helper uses an available Office application on an interactive desktop. It handles OOXML
and compatible legacy DOC, XLS and PPT files. Legacy inputs with external dependencies or Excel 4.0
macro sheets use the isolated LibreOffice path. The Host setting
`harness.documentReading.officeEngine` selects an engine. `VARIN_OFFICE_ENGINE` can override it,
and `VARIN_LIBREOFFICE_COMMAND` selects the LibreOffice executable. `office_environment` reports
available registrations and results report the actual engine and version. Word field updates and
Excel structural edits use Office COM or a LibreOffice-compatible Python UNO interpreter on
Windows, macOS or Linux. Excel delegates row and column changes, worksheet renames, sorting,
pivot refreshes, and chart source changes to the engine. An operator can set
`VARIN_LIBREOFFICE_PYTHON` to the interpreter supplied by that installation. Source
formats and engine capabilities determine which conversions and edits are available.

Structural edits pass the exact Word or Excel format to the engine. An in-place edit keeps the
original format. A new file based on a template uses the requested extension. The LibreOffice
driver checks for an export filter before editing. Before committing the candidate, Varin checks
the main part's content type and verifies that a retained VBA project is still linked to it.
Choosing a macro-free file removes VBA and reports it in the write result.

The Windows conversion entry opens a private scratch copy with macro execution disabled. It closes
its PowerPoint document without quitting the user's application. The live `computer_office` entry
uses the desktop control lane and keeps app edits distinct from saving the file to disk. The Windows
driver reports a blocking application dialog and preserves the original receipt if a COM call was
already dispatched.
Microsoft's [AutomationSecurity contract](https://learn.microsoft.com/en-us/office/vba/api/office.msoautomationsecurity)
defines the macro restriction. The original file owner commits candidate bytes after the engine
finishes. A missing write response is resolved with the original file receipt.

## Archive resource budgets

The original format owner checks ZIP entry count before AdmZip creates its entry table, rejects
ambiguous/non-canonical paths and inconsistent local headers, and validates declared and actual
expanded sizes before parsing XML. The pinned AdmZip inflater also caps actual output at the declared
size; a false small declaration cannot bypass the byte budget. CRC validation remains enabled.

Host defaults are 32 MiB per expanded part, 128 MiB across parts read by one package, and 10,000 ZIP
entries. XML DOM overhead and per-entry indexing memory motivate these resource defaults; they are
not Office format limits or download limits. Operators can configure positive integer values through
`VARIN_OFFICE_MAX_ENTRY_BYTES`, `VARIN_OFFICE_MAX_INFLATED_BYTES`, and `VARIN_OFFICE_MAX_ENTRIES`.
An invalid value fails explicitly rather than silently disabling protection. Trusted in-process callers
may supply `OfficePackage` limits for a specific workload. High compression ratios alone are allowed:
repetitive worksheet XML is legitimate, and the bounded expanded bytes provide the actual protection.

Exceeding an expansion budget reports the resource and configured value, without publishing truncated
XML as complete content. A safe overview or unaffected sections may remain readable; untouched parts
stay compressed and preserved during local edits. External LibreOffice conversion can inspect otherwise
unused parts, so its original renderer validates the whole archive's expansion and checksums before
starting the process. Raise the Host budget only for an intentionally large, trusted document.

Focused tests cover Office format detection, tracked changes and comments, mixed A1 references,
slide copy with independent charts, retained VBA, and worksheet range quoting. See
[Office workflow acceptance](../../../../../docs/runtime-acceptance.md#office-workflow-acceptance)
for checks that use actual Office applications.
