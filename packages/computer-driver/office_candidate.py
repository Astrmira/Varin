"""Edit a scratch copy in a private, owned LibreOffice instance."""

import json
import subprocess
import sys
import time
import uuid
from pathlib import Path

import uno


EXPORT_FILTERS = {
    ".docx": "Office Open XML Text",
    ".docm": "MS Word 2007 XML VBA",
    ".dotx": "Office Open XML Text Template",
    ".dotm": "MS Word 2007 XML Template",
    ".xlsx": "Calc MS Excel 2007 XML",
    ".xlsm": "Calc MS Excel 2007 VBA XML",
    ".xltx": "Calc Office Open XML Template",
    ".xltm": "Calc MS Excel 2007 XML Template",
}


def prop(name, value):
    result = uno.createUnoStruct("com.sun.star.beans.PropertyValue")
    result.Name = name
    result.Value = value
    return result


def export_filter(factory, suffix):
    name = EXPORT_FILTERS.get(suffix)
    if name and factory.hasByName(name):
        flags = next((item.Value for item in factory.getByName(name) if item.Name == "Flags"), 0)
        if flags & 0x2:  # SfxFilterFlags::EXPORT
            return name
    raise RuntimeError(f"This LibreOffice installation cannot save {suffix} files")


def apply(document, edit):
    action = edit["action"]
    if action == "update_fields":
        fields = document.getTextFields()
        fields.refresh()
        indexes = document.getDocumentIndexes()
        for index in range(indexes.getCount()):
            indexes.getByIndex(index).update()
        fields.refresh()
        return
    sheet = document.Sheets.getByName(edit["sheet"])
    if action == "rename_sheet":
        sheet.Name = edit["name"]
    elif action == "shift_sheet":
        items = sheet.Rows if edit["axis"] == "rows" else sheet.Columns
        operation = items.insertByIndex if edit["operation"] == "insert" else items.removeByIndex
        operation(edit["index"] - 1, edit["count"])
    elif action == "sort_range":
        region = sheet.getCellRangeByName(edit["range"])
        column = edit["column"] - 1
        if column >= region.Columns.getCount():
            raise ValueError("The sort column is outside the selected range")
        field = uno.createUnoStruct("com.sun.star.table.TableSortField")
        field.Field = column
        field.IsAscending = not edit.get("descending", False)
        region.sort((
            prop("SortFields", uno.Any("[]com.sun.star.table.TableSortField", (field,))),
            prop("ContainsHeader", edit.get("header", False)),
        ))
    elif action == "refresh_pivot":
        sheet.getDataPilotTables().getByName(edit["name"]).refresh()
    elif action == "chart_source":
        region = sheet.getCellRangeByName(edit["range"])
        sheet.getCharts().getByName(edit["chart"]).setRanges((region.getRangeAddress(),))
    else:
        raise ValueError("Unknown structural Office edit")


def main(command, profile, original, output, plan):
    source, target = Path(original).as_uri(), Path(output).as_uri()
    edits = json.loads(Path(plan).read_text(encoding="utf-8"))
    channel = f"pipe,name=varin-office-{uuid.uuid4().hex};urp;"
    process = subprocess.Popen(
        [command, f"-env:UserInstallation={Path(profile).as_uri()}",
         "--headless", "--nologo", "--nodefault", "--nofirststartwizard", f"--accept={channel}"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
    )
    desktop = document = None
    try:
        context = uno.getComponentContext()
        resolver = context.ServiceManager.createInstanceWithContext(
            "com.sun.star.bridge.UnoUrlResolver", context)
        deadline = time.monotonic() + 30
        while True:
            try:
                remote = resolver.resolve(f"uno:{channel}StarOffice.ComponentContext")
                break
            except Exception:
                if process.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("The private LibreOffice process did not expose UNO")
                time.sleep(0.1)
        factory = remote.ServiceManager.createInstanceWithContext("com.sun.star.document.FilterFactory", remote)
        filter_name = export_filter(factory, Path(output).suffix)
        desktop = remote.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", remote)
        document = desktop.loadComponentFromURL(source, "_blank", 0, (
            prop("Hidden", True), prop("AsTemplate", False), prop("MacroExecutionMode", 0), prop("UpdateDocMode", 0),
        ))
        if document is None:
            raise RuntimeError("LibreOffice could not open the private candidate")
        for edit in edits:
            apply(document, edit)
        if hasattr(document, "calculateAll"):
            document.calculateAll()
        document.storeToURL(target, (prop("FilterName", filter_name), prop("Overwrite", False)))
    finally:
        try:
            if document is not None:
                document.dispose()
            if desktop is not None:
                desktop.terminate()
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait()


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
