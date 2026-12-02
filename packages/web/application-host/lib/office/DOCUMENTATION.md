# Office format owner

## Reading and editing

`document_read` serves PDF and Office in new Runs. Office provides a directory and feature summary
in `overview`, compact anchored text and worksheet grids in `text`, detailed object rows in
`structure`, and rendered pages in `page-image`. Continuations stay on the same retained material.
The former Office read and render declarations remain available to their retained tool bindings.
The material uploader and workbench reader identify Office files by their contents. The workbench
uses the structured reader for section navigation, selections and quotes.

`OfficePackage` owns editable OOXML, including the macro and template variants. Word paragraph
identities, worksheet addresses, and PowerPoint shape identities are used when available.
Positional anchors require the revision that produced them. Preview and write share the original
file owner. A group of edits starts from one revision and publishes through the conditional native
file transaction. Recovery retains the original bytes and the actual write receipt. In-place edits
preserve unrelated parts. A new file can use an admitted file or material as its base. The output
format determines whether VBA is retained. Legacy binary and ODF files use a converted copy.
The Thread material store reuses that copy by original source, byte hash and engine version across
Host restarts. Encrypted files are identified at read time.

For a legacy file with VBA, the reading snapshot uses a macro-enabled intermediate when the
engine preserves the linked project. A new copy made directly from the source requests its final
macro-enabled format, with the corresponding macro-enabled document as an intermediate when
needed for template output. A pinned base keeps its observed revision. A reading conversion
that omits VBA records that fact, and a later macro-preserving write asks for the original source.
Legacy conversion cache entries distinguish macro-enabled and macro-free outputs.

The worksheet reader lets users drag a range, extend it with Shift and the arrow keys, or enter
its address. The quote reads the full range from the retained revision and links back to the
same worksheet and range.

Word supports tracked text edits and comments. Revision resolution applies by author or document
object and covers formatting, table changes, paragraph marks and both ends of a tracked move.
Spreadsheet reads keep the formula, formatted stored value and recalculation state distinct.
PowerPoint copies charts, embedded workbooks and notes as separate parts. When chart data changes,
updated caches and ranges point to the same data in the embedded workbook. A single-plot chart can
grow or shrink its series. A combination chart keeps its plot assignments. The same
object comparison feeds the write summary, chat cards, and Recovery. The model's output reader can
page through the retained changes, and the chat card pages through links to affected objects.
Recovery can also render both versions and list the pages whose pixels differ.

## Engines

`renderer.ts` runs candidates through the Host's managed process owner. In automatic mode the
Windows helper uses an available Office application on an interactive desktop. It handles OOXML
and compatible legacy DOC, XLS and PPT files. Legacy inputs with external dependencies or Excel 4.0
macro sheets use the isolated LibreOffice path. The Host setting
`harness.documentReading.officeEngine` selects an engine. `VARIN_OFFICE_ENGINE` can override it,
and `VARIN_LIBREOFFICE_COMMAND` selects the LibreOffice executable. `office_environment` reports
available registrations and the actual engine/version used by results. Structural spreadsheet
edits and Word field updates use Office COM or a LibreOffice-compatible Python UNO interpreter on
Windows, macOS or Linux. Varin checks the LibreOffice installation first. An operator can set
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

Focused tests cover tracked changes and comments, mixed A1 references and display formats, slide
copy with independent charts, and retained package parts. Verify layout, formula recalculation and
the live document bridge with the selected Office application on an actual desktop.
