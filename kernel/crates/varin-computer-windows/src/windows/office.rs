//! Headless conversion of a private candidate in a logged-in Windows session.
use crate::protocol::Request;
use serde_json::{Value, json};
use std::{ffi::OsString, path::Path, sync::mpsc, thread, time::Duration};
use windows::{
    Win32::{
        Foundation::{DISP_E_PARAMNOTFOUND, HANDLE, HWND},
        System::{
            Com::{
                CLSCTX_LOCAL_SERVER, CLSIDFromProgID, COINIT_APARTMENTTHREADED, CoCancelCall,
                CoCreateInstance, CoDisableCallCancellation, CoEnableCallCancellation,
                CoInitializeEx, CoUninitialize, DISPATCH_FLAGS, DISPATCH_METHOD,
                DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS, IDispatch,
            },
            Ole::GetActiveObject,
            StationsAndDesktops::{
                GetProcessWindowStation, GetUserObjectInformationW, UOI_FLAGS, USEROBJECTFLAGS,
            },
            Threading::GetCurrentThreadId,
            Variant::{VARIANT, VT_BOOL, VT_BSTR, VT_EMPTY, VT_ERROR, VT_NULL, VT_R8},
        },
        UI::{
            Input::KeyboardAndMouse::IsWindowEnabled,
            WindowsAndMessaging::{GW_ENABLEDPOPUP, GetWindow, GetWindowTextW, IsWindowVisible},
        },
    },
    core::{BSTR, GUID, IUnknown, Interface, PCWSTR},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Debug)]
pub struct OfficeDialog(String);
impl std::fmt::Display for OfficeDialog {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "Office is waiting for its dialog '{}'. Resolve it in Office before continuing.",
            self.0
        )
    }
}
impl std::error::Error for OfficeDialog {}

fn modal_window(owner: HWND) -> Option<OfficeDialog> {
    let popup = unsafe { GetWindow(owner, GW_ENABLEDPOPUP) }.ok()?;
    if popup == owner
        || !unsafe { IsWindowVisible(popup).as_bool() }
        || unsafe { IsWindowEnabled(owner).as_bool() }
    {
        return None;
    }
    let mut title = [0u16; 1024];
    let len = unsafe { GetWindowTextW(popup, &mut title) }.max(0) as usize;
    Some(OfficeDialog(if len == 0 {
        "dialog".into()
    } else {
        String::from_utf16_lossy(&title[..len])
    }))
}

fn with_modal_feedback<T>(app: &IDispatch, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    let owner = get(app, "Hwnd")
        .ok()
        .and_then(|value| i64::try_from(&value).ok())
        .filter(|value| *value != 0);
    let Some(owner) = owner else {
        return operation();
    };
    if let Some(dialog) = modal_window(HWND(owner as isize as *mut _)) {
        return Err(Box::new(dialog));
    }
    if unsafe { CoEnableCallCancellation(None) }.is_err() {
        return operation();
    }
    struct CancelGuard;
    impl Drop for CancelGuard {
        fn drop(&mut self) {
            let _ = unsafe { CoDisableCallCancellation(None) };
        }
    }
    let _cancellation = CancelGuard;
    let caller = unsafe { GetCurrentThreadId() };
    thread::scope(|scope| {
        let (done, finished) = mpsc::channel::<()>();
        let watch = scope.spawn(move || {
            let _apartment = ComApartment::new().ok()?;
            let mut dialog = None;
            while let Err(mpsc::RecvTimeoutError::Timeout) =
                finished.recv_timeout(Duration::from_millis(200))
            {
                if let Some(blocked) = modal_window(HWND(owner as isize as *mut _)) {
                    dialog = Some(blocked);
                    // Cancellation only interrupts the client wait. The original dispatch
                    // receipt still owns any possible document or disk change.
                    if unsafe { CoCancelCall(caller, 0) }.is_ok() {
                        break;
                    }
                }
            }
            dialog
        });
        let result = operation();
        drop(done);
        let dialog = watch.join().ok().flatten();
        result.map_err(|error| dialog.map_or(error, |dialog| Box::new(dialog)))
    })
}

fn modal_for_application(request: &Request, family: Option<&str>) -> Option<OfficeDialog> {
    super::window::inventory(request)
        .ok()?
        .iter()
        .find_map(|app| {
            let name = app.name.to_ascii_lowercase();
            let kind = match name.trim_end_matches(".exe") {
                "winword" | "wps" => "docx",
                "excel" | "et" => "xlsx",
                "powerpnt" | "wpp" => "pptx",
                _ => return None,
            };
            if family.is_some_and(|family| family != kind) {
                return None;
            }
            app.windows
                .iter()
                .filter(|window| window.visible && !window.cloaked)
                .find_map(|window| modal_window(HWND(window.handle as *mut _)))
        })
}
const APPS: [(&str, &str, &str); 6] = [
    ("microsoft", "docx", "Word.Application"),
    ("microsoft", "xlsx", "Excel.Application"),
    ("microsoft", "pptx", "PowerPoint.Application"),
    ("wps", "docx", "kwps.Application"),
    ("wps", "xlsx", "ket.Application"),
    ("wps", "pptx", "kwpp.Application"),
];

fn interactive_desktop() -> bool {
    let Ok(station) = (unsafe { GetProcessWindowStation() }) else {
        return false;
    };
    let mut flags = USEROBJECTFLAGS::default();
    // WSF_VISIBLE denotes the interactive window station (services run on a separate station).
    unsafe {
        GetUserObjectInformationW(
            HANDLE(station.0),
            UOI_FLAGS,
            Some((&mut flags as *mut USEROBJECTFLAGS).cast()),
            std::mem::size_of_val(&flags) as u32,
            None,
        )
    }
    .is_ok()
        && flags.dwFlags & 1 != 0
}

fn class(name: &str) -> windows::core::Result<GUID> {
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    unsafe { CLSIDFromProgID(PCWSTR(wide.as_ptr())) }
}

struct ComApartment;
impl ComApartment {
    fn new() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        }
        Ok(Self)
    }
}
impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

fn invoke(
    object: &IDispatch,
    member: &str,
    flags: DISPATCH_FLAGS,
    mut arguments: Vec<VARIANT>,
) -> Result<VARIANT> {
    let name: Vec<_> = member.encode_utf16().chain([0]).collect();
    let mut id = 0;
    let null = GUID::zeroed();
    unsafe {
        object.GetIDsOfNames(&null, &PCWSTR(name.as_ptr()), 1, 0, &mut id)?;
    }
    arguments.reverse();
    let mut property_put = -3; // DISPID_PROPERTYPUT
    let put = flags == DISPATCH_PROPERTYPUT;
    let params = DISPPARAMS {
        rgvarg: arguments.as_mut_ptr(),
        cArgs: arguments.len() as u32,
        rgdispidNamedArgs: if put {
            &mut property_put
        } else {
            std::ptr::null_mut()
        },
        cNamedArgs: u32::from(put),
    };
    let mut result = VARIANT::default();
    unsafe { object.Invoke(id, &null, 0, flags, &params, Some(&mut result), None, None) }
        .map_err(|error| format!("{member}: {error}"))?;
    Ok(result)
}
fn get(object: &IDispatch, member: &str) -> Result<VARIANT> {
    invoke(object, member, DISPATCH_PROPERTYGET, vec![])
}
fn object(parent: &IDispatch, member: &str) -> Result<IDispatch> {
    Ok(IDispatch::try_from(&get(parent, member)?)?)
}
fn item(parent: &IDispatch, member: &str, arguments: Vec<VARIANT>) -> Result<IDispatch> {
    Ok(IDispatch::try_from(&invoke(
        parent,
        member,
        DISPATCH_PROPERTYGET | DISPATCH_METHOD,
        arguments,
    )?)?)
}
fn set(target: &IDispatch, member: &str, value: VARIANT) -> Result<()> {
    invoke(target, member, DISPATCH_PROPERTYPUT, vec![value])?;
    Ok(())
}
fn call(target: &IDispatch, member: &str, args: Vec<VARIANT>) -> Result<VARIANT> {
    invoke(target, member, DISPATCH_METHOD, args)
}
fn missing() -> VARIANT {
    let mut value = VARIANT::default();
    unsafe {
        let value = &mut *value.Anonymous.Anonymous;
        value.vt = VT_ERROR;
        value.Anonymous.scode = DISP_E_PARAMNOTFOUND.0;
    }
    value
}

struct CreatedApp {
    dispatch: IDispatch,
    quit: bool,
}
impl Drop for CreatedApp {
    fn drop(&mut self) {
        if self.quit {
            let _ = call(&self.dispatch, "Quit", vec![]);
        }
    }
}

fn output_type(family: &str, extension: &str) -> Option<i32> {
    Some(match (family, extension) {
        ("docx", "docx") => 12,
        ("docx", "docm") => 13,
        ("docx", "dotx") => 14,
        ("docx", "dotm") => 15,
        ("docx", "doc") => 0,
        ("docx", "pdf") => 17,
        ("docx", "rtf") => 6,
        ("docx", "odt") => 23,
        ("xlsx", "xlsx") => 51,
        ("xlsx", "xlsm") => 52,
        ("xlsx", "xltm") => 53,
        ("xlsx", "xltx") => 54,
        ("xlsx", "xls") => 56,
        ("xlsx", "xlsb") => 50,
        ("xlsx", "csv") => 6,
        ("xlsx", "ods") => 60,
        ("pptx", "pptx") => 24,
        ("pptx", "pptm") => 25,
        ("pptx", "potm") => 27,
        ("pptx", "ppt") => 1,
        ("pptx", "pdf") => 32,
        ("pptx", "odp") => 35,
        ("xlsx", "pdf") => 0,
        _ => return None,
    })
}

fn app_version(app: &IDispatch) -> Result<String> {
    let release = string_property(app, "Version")?;
    let build = get(app, "Build").ok().and_then(|value| {
        BSTR::try_from(&value)
            .ok()
            .map(|value| value.to_string())
            .or_else(|| i32::try_from(&value).ok().map(|value| value.to_string()))
    });
    Ok(build
        .filter(|build| !build.is_empty())
        .map_or(release.clone(), |build| format!("{release} ({build})")))
}

fn version(engine: &str, family: &str) -> Result<()> {
    let (_, _, class) = registered_apps()
        .find(|(kind, format, _)| *kind == engine && *format == family)
        .ok_or("Unsupported Office engine or document family")?;
    let active = active_apps()
        .into_iter()
        .find(|(kind, format, _)| kind == engine && *format == family);
    let version = match active {
        Some((_, _, dispatch)) => app_version(&dispatch)?,
        None => {
            let app = CreatedApp {
                dispatch: unsafe { CoCreateInstance(&class, None, CLSCTX_LOCAL_SERVER)? },
                quit: family != "pptx",
            };
            app_version(&app.dispatch)?
        }
    };
    println!("{}", json!({ "version": version }));
    Ok(())
}

fn convert(
    engine: &str,
    family: &str,
    source: &Path,
    output: &Path,
    edits: Option<&Path>,
) -> Result<()> {
    let edits: Vec<Value> = match edits {
        Some(path) => serde_json::from_slice(&std::fs::read(path)?)?,
        None => Vec::new(),
    };
    let (_, _, program) = APPS
        .iter()
        .find(|(kind, kind_family, _)| *kind == engine && *kind_family == family)
        .ok_or("Unsupported Office engine or document family")?;
    let editable_template = matches!(
        source.extension().and_then(|extension| extension.to_str()),
        Some("xltx" | "xltm")
    );
    let source = source
        .to_str()
        .ok_or("The input path is not valid Unicode")?;
    let filename = output
        .to_str()
        .ok_or("The output path is not valid Unicode")?;
    let extension = output
        .extension()
        .and_then(|ext| ext.to_str())
        .ok_or("The output format is missing")?;
    let file_type = output_type(family, extension)
        .ok_or("The Office application cannot create this output format")?;
    let powerpoint = family == "pptx";
    let app = CreatedApp {
        dispatch: unsafe { CoCreateInstance(&class(program)?, None, CLSCTX_LOCAL_SERVER)? },
        quit: !powerpoint,
    };
    let app_dispatch = &app.dispatch;
    let version = app_version(app_dispatch)?;
    let previous_security = get(app_dispatch, "AutomationSecurity")?;
    set(app_dispatch, "AutomationSecurity", 3.into())?;
    let opened = (|| {
        let path_value = VARIANT::from(source);
        let document = match family {
            "docx" => {
                set(app_dispatch, "DisplayAlerts", 0.into())?;
                let options = object(app_dispatch, "Options")?;
                let previous = get(&options, "UpdateLinksAtOpen")?;
                set(&options, "UpdateLinksAtOpen", false.into())?;
                let documents = object(app_dispatch, "Documents");
                let opened = documents.and_then(|documents| {
                    call(
                        &documents,
                        "Open",
                        vec![
                            path_value,
                            false.into(),
                            true.into(),
                            false.into(),
                            missing(),
                            missing(),
                            false.into(),
                            missing(),
                            missing(),
                            missing(),
                            missing(),
                            false.into(),
                            false.into(),
                            missing(),
                            true.into(),
                        ],
                    )
                });
                let _ = set(&options, "UpdateLinksAtOpen", previous);
                opened?
            }
            "xlsx" => {
                set(app_dispatch, "DisplayAlerts", false.into())?;
                set(app_dispatch, "EnableEvents", false.into())?;
                call(
                    &object(app_dispatch, "Workbooks")?,
                    "Open",
                    vec![
                        path_value,
                        0.into(),
                        true.into(),
                        missing(),
                        missing(),
                        missing(),
                        true.into(),
                        missing(),
                        missing(),
                        editable_template.into(),
                    ],
                )?
            }
            "pptx" => call(
                &object(app_dispatch, "Presentations")?,
                "Open",
                vec![path_value, (-1).into(), 0.into(), 0.into()],
            )?,
            _ => return Err("Unsupported Office application".into()),
        };
        Ok::<_, Box<dyn std::error::Error>>(IDispatch::try_from(&document)?)
    })();
    // PowerPoint may be the user's existing app. Restore its setting even when Open fails.
    let restored = set(app_dispatch, "AutomationSecurity", previous_security);
    let document = opened?;
    let action = (|| {
        restored?;
        for edit in &edits {
            edit_candidate(family, &document, edit)?;
        }
        if family == "xlsx" {
            call(app_dispatch, "CalculateFullRebuild", vec![])?;
            if extension == "pdf" {
                call(
                    &document,
                    "ExportAsFixedFormat",
                    vec![0.into(), filename.into()],
                )?;
            } else {
                call(&document, "SaveAs", vec![filename.into(), file_type.into()])?;
            }
        } else {
            call(
                &document,
                if family == "docx" {
                    "SaveAs2"
                } else {
                    "SaveCopyAs"
                },
                vec![filename.into(), file_type.into()],
            )?;
        }
        Ok::<_, Box<dyn std::error::Error>>(())
    })();
    let close = if powerpoint {
        call(&document, "Close", vec![])
    } else {
        call(&document, "Close", vec![false.into()])
    };
    action?;
    close?;
    println!("{}", serde_json::json!({ "version": version }));
    Ok(())
}

pub fn run(args: &[OsString]) -> Result<()> {
    match args {
        [mode, engine, family] if mode == "version" && interactive_desktop() => {
            let _com = ComApartment::new()?;
            version(
                engine.to_str().ok_or("The Office engine is invalid")?,
                family.to_str().ok_or("The Office family is invalid")?,
            )
        }
        [probe] if probe == "probe" => {
            let mut engines = Vec::new();
            if interactive_desktop() {
                let _com = ComApartment::new()?;
                for (engine, family, program) in APPS {
                    if class(program).is_ok() {
                        engines.push(serde_json::json!({ "id": engine, "family": family }));
                    }
                }
            }
            println!("{}", serde_json::json!(engines));
            Ok(())
        }
        [mode, engine, family, source, output] if mode == "convert" && interactive_desktop() => {
            let _com = ComApartment::new()?;
            convert(
                engine.to_str().ok_or("The Office engine is invalid")?,
                family.to_str().ok_or("The Office family is invalid")?,
                Path::new(source),
                Path::new(output),
                None,
            )
        }
        [mode, engine, family, source, output, edits]
            if mode == "convert" && interactive_desktop() =>
        {
            let _com = ComApartment::new()?;
            convert(
                engine.to_str().ok_or("The Office engine is invalid")?,
                family.to_str().ok_or("The Office family is invalid")?,
                Path::new(source),
                Path::new(output),
                Some(Path::new(edits)),
            )
        }
        _ => Err(
            "Office conversion requires a logged-in Windows desktop and a valid conversion command"
                .into(),
        ),
    }
}

fn edit_candidate(family: &str, document: &IDispatch, edit: &Value) -> Result<()> {
    let action = edit["action"]
        .as_str()
        .ok_or("Missing Office edit action")?;
    if action == "update_fields" && family == "docx" {
        let fields = object(document, "Fields")?;
        for index in 1..=collection_count(&fields)? {
            let field = item(&fields, "Item", vec![index.into()])?;
            // Internal references, sequences, page numbers and counts. Linked
            // fields (DDE, INCLUDETEXT, databases) retain their stored contents.
            if matches!(
                i32::try_from(&get(&field, "Type")?)?,
                3 | 10 | 12 | 26 | 33 | 37 | 72
            ) {
                call(&field, "Update", vec![])?;
            }
        }
        let contents = object(document, "TablesOfContents")?;
        for index in 1..=collection_count(&contents)? {
            call(
                &item(&contents, "Item", vec![index.into()])?,
                "Update",
                vec![],
            )?;
        }
        call(document, "Repaginate", vec![])?;
        return Ok(());
    }
    if family != "xlsx" {
        return Err("This structural operation requires a spreadsheet engine".into());
    }
    let member = |key: &str| edit[key].as_str().ok_or("Missing spreadsheet edit field");
    let integer = |key: &str| {
        edit[key]
            .as_u64()
            .and_then(|value| i32::try_from(value).ok())
            .filter(|value| *value > 0)
            .ok_or("Worksheet indexes and counts must be positive")
    };
    let sheet = item(
        &object(document, "Worksheets")?,
        "Item",
        vec![member("sheet")?.into()],
    )?;
    let range = |reference: &str| item(&sheet, "Range", vec![reference.into()]);
    match action {
        "rename_sheet" => set(&sheet, "Name", member("name")?.into())?,
        "shift_sheet" => {
            let index = integer("index")?;
            let last = index
                .checked_add(integer("count")? - 1)
                .ok_or("Worksheet coordinates exceed Excel's grid")?;
            let cells = object(&sheet, "Cells")?;
            let members = match member("axis")? {
                "rows" if last <= 1048576 => [index, 1, last, 1, 0],
                "columns" if last <= 16384 => [1, index, 1, last, 1],
                _ => return Err("Worksheet coordinates exceed Excel's grid".into()),
            };
            let start = item(&cells, "Item", vec![members[0].into(), members[1].into()])?;
            let end = item(&cells, "Item", vec![members[2].into(), members[3].into()])?;
            let region = item(&sheet, "Range", vec![start.into(), end.into()])?;
            let whole = object(
                &region,
                if members[4] == 0 {
                    "EntireRow"
                } else {
                    "EntireColumn"
                },
            )?;
            let method = match member("operation")? {
                "insert" => "Insert",
                "delete" => "Delete",
                _ => return Err("Use insert or delete".into()),
            };
            call(&whole, method, vec![])?;
        }
        "sort_range" => {
            let region = range(member("range")?)?;
            let column = integer("column")?;
            if column > collection_count(&object(&region, "Columns")?)? {
                return Err("The sort column is outside the selected range".into());
            }
            let key = item(
                &object(&region, "Cells")?,
                "Item",
                vec![1.into(), column.into()],
            )?;
            let order: i32 = if edit["descending"].as_bool() == Some(true) {
                2
            } else {
                1
            };
            let header: i32 = if edit["header"].as_bool() == Some(true) {
                1
            } else {
                2
            };
            call(
                &region,
                "Sort",
                vec![
                    key.into(),
                    order.into(),
                    missing(),
                    missing(),
                    missing(),
                    missing(),
                    missing(),
                    header.into(),
                ],
            )?;
        }
        "refresh_pivot" => {
            let table = item(&sheet, "PivotTables", vec![member("name")?.into()])?;
            call(&table, "RefreshTable", vec![])?;
        }
        "chart_source" => {
            let chart = item(&sheet, "ChartObjects", vec![member("chart")?.into()])?;
            call(
                &object(&chart, "Chart")?,
                "SetSourceData",
                vec![range(member("range")?)?.into()],
            )?;
        }
        _ => return Err("Unknown structural edit".into()),
    }
    Ok(())
}

fn registered_apps() -> impl Iterator<Item = (&'static str, &'static str, GUID)> {
    APPS.into_iter()
        .filter_map(|(engine, family, program)| class(program).ok().map(|id| (engine, family, id)))
}
pub fn live_available() -> bool {
    registered_apps().next().is_some()
}

fn active_apps() -> Vec<(String, &'static str, IDispatch)> {
    let mut seen = Vec::new();
    registered_apps()
        .filter_map(|(engine, family, id)| {
            if seen.contains(&id) {
                return None;
            }
            seen.push(id);
            let mut unknown: Option<IUnknown> = None;
            unsafe {
                GetActiveObject(&id, None, &mut unknown).ok()?;
            }
            Some((engine.to_string(), family, unknown?.cast().ok()?))
        })
        .collect()
}
fn docs_member(family: &str) -> &'static str {
    match family {
        "docx" => "Documents",
        "xlsx" => "Workbooks",
        _ => "Presentations",
    }
}
fn document_kind(family: &str) -> &'static str {
    match family {
        "docx" => "text",
        "xlsx" => "spreadsheet",
        _ => "presentation",
    }
}
fn string_property(object: &IDispatch, name: &str) -> Result<String> {
    Ok(BSTR::try_from(&get(object, name)?)?.to_string())
}
fn saved(document: &IDispatch) -> Result<bool> {
    Ok(bool::try_from(&get(document, "Saved")?)?)
}
fn document_projection(engine: &str, family: &str, document: &IDispatch) -> Result<Value> {
    let title = string_property(document, "Name")?;
    let name = string_property(document, "FullName")?;
    let id = format!("{engine}:{family}:{name}");
    Ok(
        json!({ "id": id, "title": title, "url": name, "kind": document_kind(family), "modified": !saved(document)? }),
    )
}
fn value(value: &VARIANT) -> Value {
    let kind = unsafe { value.Anonymous.Anonymous.vt };
    match kind {
        VT_EMPTY | VT_NULL => Value::Null,
        VT_BOOL => bool::try_from(value).map_or(Value::Null, |value| json!(value)),
        VT_R8 => f64::try_from(value).map_or(Value::Null, |value| json!(value)),
        VT_BSTR => BSTR::try_from(value).map_or(Value::Null, |value| json!(value.to_string())),
        _ => Value::Null,
    }
}
fn argument(value: &Value) -> Result<VARIANT> {
    match value {
        Value::Null => Ok(VARIANT::default()),
        Value::Bool(value) => Ok((*value).into()),
        Value::String(value) => Ok(value.as_str().into()),
        Value::Number(value) => Ok(value
            .as_f64()
            .ok_or("The cell value is not a number")?
            .into()),
        _ => Err("Use numbers, strings, booleans or null for values".into()),
    }
}

fn cell_array(range: &IDispatch, rows: i32, cols: i32) -> Result<Vec<Vec<Value>>> {
    let cells = object(range, "Cells")?;
    (1..=rows)
        .map(|row| {
            (1..=cols)
                .map(|column| {
                    let cell = item(&cells, "Item", vec![row.into(), column.into()])?;
                    Ok(value(&get(&cell, "Value2")?))
                })
                .collect()
        })
        .collect()
}
fn collection_count(collection: &IDispatch) -> Result<i32> {
    Ok(i32::try_from(&get(collection, "Count")?)?)
}
fn act_live(
    app: &IDispatch,
    family: &str,
    doc: &IDispatch,
    request: &Request,
    before_effect: impl Fn() -> Result<()>,
) -> Result<Value> {
    let action = request.value("act");
    let kind = action["kind"]
        .as_str()
        .ok_or("Select an Office document operation")?;
    let range = action["range"].as_str();
    let target = action["path"].as_str().or_else(|| action["url"].as_str());
    if kind == "save" || kind == "export" {
        if let Some(target) = target {
            if !Path::new(target).is_absolute() || target.starts_with("\\\\") {
                return Err("Select an absolute local output path".into());
            }
            if target.eq_ignore_ascii_case(&string_property(doc, "FullName")?) {
                return Err("Use Save for the current document path".into());
            }
            let extension = Path::new(target)
                .extension()
                .and_then(|e| e.to_str())
                .ok_or("The destination extension is missing")?;
            let file_type =
                output_type(family, extension).ok_or("The destination format is unsupported")?;
            before_effect()?;
            if family == "xlsx" && extension == "pdf" {
                call(doc, "ExportAsFixedFormat", vec![0.into(), target.into()])?;
            } else {
                let method = match (family, kind) {
                    ("docx", _) => "SaveAs2",
                    ("pptx", "export") => "SaveCopyAs",
                    _ => "SaveAs",
                };
                call(doc, method, vec![target.into(), file_type.into()])?;
            }
        } else {
            if kind == "export" || string_property(doc, "Path")?.is_empty() {
                return Err("This document needs a local output path".into());
            }
            before_effect()?;
            call(doc, "Save", vec![])?;
        }
        return Ok(json!({ "ok":true, "target":target, "modified":!saved(doc)? }));
    }
    if family == "xlsx" {
        let collection = object(doc, "Worksheets")?;
        let sheet = item(
            &collection,
            "Item",
            vec![
                action["sheet"]
                    .as_str()
                    .map_or_else(|| 1.into(), VARIANT::from),
            ],
        )?;
        let name = string_property(&sheet, "Name")?;
        let address = range.ok_or("Select a worksheet range such as A1:B4")?;
        if !address
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '$' || c == ':')
        {
            return Err("Use a rectangular A1 range".into());
        }
        let region = item(&sheet, "Range", vec![address.into()])?;
        let rows = collection_count(&object(&region, "Rows")?)?;
        let cols = collection_count(&object(&region, "Columns")?)?;
        if kind == "write" {
            let target = action["values"]
                .as_array()
                .ok_or("Values must match the selected range")?;
            if target.len() != rows as usize
                || target
                    .iter()
                    .any(|row| row.as_array().is_none_or(|row| row.len() != cols as usize))
            {
                return Err("Values must match the selected range".into());
            }
            let parsed: Vec<Vec<_>> = target
                .iter()
                .map(|row| row.as_array().unwrap().iter().map(argument).collect())
                .collect::<Result<_>>()?;
            let before = cell_array(&region, rows, cols)?;
            let cells = object(&region, "Cells")?;
            for (row, values) in parsed.into_iter().enumerate() {
                for (column, value) in values.into_iter().enumerate() {
                    let cell = item(
                        &cells,
                        "Item",
                        vec![((row + 1) as i32).into(), ((column + 1) as i32).into()],
                    )?;
                    before_effect()?;
                    set(&cell, "Value2", value)?;
                }
            }
            let mut receipt = json!({ "ok":true });
            if let Ok(after) = cell_array(&region, rows, cols) {
                receipt["changes"] =
                    json!({"sheet":name,"range":address,"before":before,"after":after});
            }
            if let Ok(saved) = saved(doc) {
                receipt["modified"] = json!(!saved);
            }
            return Ok(receipt);
        }
        if kind != "read" {
            return Err("Use read or write for a worksheet range".into());
        }
        return Ok(
            json!({ "ok":true, "sheet":name, "range":address, "values":cell_array(&region, rows, cols)?, "modified":!saved(doc)? }),
        );
    }
    let destination = if family == "docx" {
        if let Some(paragraph) = range.and_then(|range| range.strip_prefix("paragraph:")) {
            let paragraph: i32 = paragraph.parse()?;
            object(
                &item(&object(doc, "Paragraphs")?, "Item", vec![paragraph.into()])?,
                "Range",
            )?
        } else if range == Some("selection") {
            let selection = object(app, "Selection")?;
            if string_property(&object(&selection, "Document")?, "FullName")?
                != string_property(doc, "FullName")?
            {
                return Err("The live selection belongs to a different document".into());
            }
            object(&selection, "Range")?
        } else if range.is_none() {
            object(doc, "Content")?
        } else {
            return Err("Use selection or paragraph:N for Word".into());
        }
    } else {
        let selector = range.ok_or("Use slide:N/shape:N to select PowerPoint shape text")?;
        let (slide, shape) = selector
            .strip_prefix("slide:")
            .and_then(|value| value.split_once("/shape:"))
            .ok_or("Use slide:N/shape:N to select PowerPoint shape text")?;
        let slide = item(
            &object(doc, "Slides")?,
            "Item",
            vec![slide.parse::<i32>()?.into()],
        )?;
        let shape = item(
            &object(&slide, "Shapes")?,
            "Item",
            vec![shape.parse::<i32>()?.into()],
        )?;
        object(&object(&shape, "TextFrame")?, "TextRange")?
    };
    if kind == "read" {
        let text = string_property(&destination, "Text")?;
        return Ok(
            json!({"ok":true, "text":crate::protocol::limit_text(&text, crate::protocol::text_limit(request.value("textLimit"))), "modified":!saved(doc)?}),
        );
    }
    let text = action["text"]
        .as_str()
        .ok_or("Provide text for this Office edit")?;
    if kind == "insert" && family == "docx" {
        before_effect()?;
        call(&destination, "InsertAfter", vec![text.into()])?;
    } else if kind == "write" && range.is_some() {
        before_effect()?;
        set(&destination, "Text", text.into())?;
    } else {
        return Err("Select a paragraph, selection or shape to replace its text".into());
    }
    Ok(json!({ "ok":true, "modified":!saved(doc)? }))
}

pub fn live(request: &Request, before_effect: impl Fn() -> Result<()>) -> Result<Value> {
    let family = match request.text("op") {
        "open" => office_family(Path::new(request.text("path"))),
        "act" => act_family(request),
        _ => None,
    };
    if let Some(dialog) = modal_for_application(request, family) {
        return Err(Box::new(dialog));
    }
    live_request(request, before_effect).map_err(|error| {
        modal_for_application(request, family).map_or(error, |dialog| Box::new(dialog))
    })
}

fn office_family(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "docx" | "docm" | "dotx" | "dotm" | "doc" | "rtf" | "odt" => Some("docx"),
        "xlsx" | "xlsm" | "xltx" | "xltm" | "xls" | "xlsb" | "ods" => Some("xlsx"),
        "pptx" | "pptm" | "potx" | "potm" | "ppsx" | "ppt" | "odp" => Some("pptx"),
        _ => None,
    }
}

fn live_request(request: &Request, before_effect: impl Fn() -> Result<()>) -> Result<Value> {
    let mut apps = active_apps();
    let op = request.text("op");
    if op == "launch" {
        if !apps.is_empty() {
            return Ok(json!({"ok":true,"alreadyRunning":true,"status":{"running":true}}));
        }
        let (_, family, id) = registered_apps()
            .next()
            .ok_or("No supported Office application is installed")?;
        before_effect()?;
        let dispatch: IDispatch = unsafe { CoCreateInstance(&id, None, CLSCTX_LOCAL_SERVER)? };
        set(
            &dispatch,
            "Visible",
            if family == "pptx" {
                (-1).into()
            } else {
                true.into()
            },
        )?;
        return Ok(json!({"ok":true,"status":{"running":true}}));
    }
    if op == "open" {
        let path = request.text("path");
        let path_obj = Path::new(path);
        if !path_obj.is_absolute() || path.starts_with("\\\\") {
            return Err("Select an absolute local Office path".into());
        }
        let family = office_family(path_obj)
            .ok_or("The file extension does not select an installed Office application")?;
        let (engine, dispatch) = match apps.iter().find(|(_, current, _)| *current == family) {
            Some((engine, _, active)) => (engine.clone(), active.clone()),
            None => {
                let (engine, _, id) = registered_apps()
                    .find(|(_, kind, _)| *kind == family)
                    .ok_or("This Office application is unavailable")?;
                before_effect()?;
                let active = unsafe { CoCreateInstance(&id, None, CLSCTX_LOCAL_SERVER)? };
                (engine.to_string(), active)
            }
        };
        let collection = object(&dispatch, docs_member(family))?;
        let security = get(&dispatch, "AutomationSecurity")?;
        before_effect()?;
        set(&dispatch, "AutomationSecurity", 3.into())?;
        let arguments = match family {
            "xlsx" => vec![path.into(), 0.into()],
            "pptx" => vec![path.into(), 0.into(), 0.into(), (-1).into()],
            _ => vec![path.into()],
        };
        let opened = with_modal_feedback(&dispatch, || call(&collection, "Open", arguments));
        let restored = set(&dispatch, "AutomationSecurity", security);
        let document = IDispatch::try_from(&opened?)?;
        restored?;
        set(
            &dispatch,
            "Visible",
            if family == "pptx" {
                (-1).into()
            } else {
                true.into()
            },
        )?;
        return Ok(json!({ "ok":true, "doc":document_projection(&engine, family, &document)? }));
    }
    let mut projections = Vec::new();
    let mut documents = Vec::new();
    for (engine, family, app) in apps.drain(..) {
        if act_family(request).is_some_and(|selected| selected != family) {
            continue;
        }
        let collection = object(&app, docs_member(family))?;
        for ordinal in 1..=collection_count(&collection)? {
            let doc = item(&collection, "Item", vec![ordinal.into()])?;
            projections.push(document_projection(&engine, family, &doc)?);
            documents.push((family, app.clone(), doc));
        }
    }
    if op == "status" || op == "docs" {
        return Ok(
            json!({"ok":true, "status":{"running": !projections.is_empty()}, "docs":projections}),
        );
    }
    if op != "act" {
        return Err("Unknown live Office operation".into());
    }
    let act = request.value("act");
    let id = act["doc"].as_str();
    let mut matches = projections.iter().enumerate().filter(|(_, document)| {
        id.is_none_or(|id| {
            ["id", "title", "url"]
                .iter()
                .any(|key| document[key].as_str() == Some(id))
        })
    });
    let (index, _) = matches
        .next()
        .ok_or("The selected Office document is not open")?;
    if matches.next().is_some() {
        return Err("Select a unique Office document ID from docs".into());
    }
    let (family, app, document) = &documents[index];
    with_modal_feedback(app, || {
        act_live(app, family, document, request, before_effect)
    })
}

fn act_family(request: &Request) -> Option<&'static str> {
    if request.text("op") != "act" {
        return None;
    }
    match request.value("act")["doc"].as_str()?.split(':').nth(1)? {
        "docx" => Some("docx"),
        "xlsx" => Some("xlsx"),
        "pptx" => Some("pptx"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::{
        Win32::UI::{
            Input::KeyboardAndMouse::EnableWindow,
            WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, SW_SHOWNOACTIVATE, ShowWindow, WINDOW_EX_STYLE,
                WS_POPUP,
            },
        },
        core::w,
    };

    #[test]
    fn uses_the_requested_macro_or_template_format() {
        for (family, extension, expected) in [
            ("docx", "docm", 13),
            ("docx", "dotx", 14),
            ("docx", "dotm", 15),
            ("xlsx", "xlsm", 52),
            ("xlsx", "xltx", 54),
            ("xlsx", "xltm", 53),
            ("pptx", "pptm", 25),
            ("pptx", "potm", 27),
        ] {
            assert_eq!(output_type(family, extension), Some(expected));
        }
        assert_eq!(output_type("xlsx", "docm"), None);
    }

    #[test]
    #[ignore = "requires an interactive desktop for two test-owned windows"]
    fn identifies_an_enabled_owned_popup_only_while_the_owner_is_disabled() {
        struct TestWindow(HWND);
        impl Drop for TestWindow {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        let owner = TestWindow(unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("Static"),
                w!("Office fixture"),
                WS_POPUP,
                -30000,
                -30000,
                64,
                64,
                None,
                None,
                None,
                None,
            )
            .unwrap()
        });
        let popup = TestWindow(unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("Static"),
                w!("Save document"),
                WS_POPUP,
                -30000,
                -30000,
                64,
                64,
                Some(owner.0),
                None,
                None,
                None,
            )
            .unwrap()
        });
        unsafe {
            let _ = ShowWindow(owner.0, SW_SHOWNOACTIVATE);
            let _ = ShowWindow(popup.0, SW_SHOWNOACTIVATE);
        }
        assert!(modal_window(owner.0).is_none());
        unsafe {
            let _ = EnableWindow(owner.0, false);
        }
        assert_eq!(modal_window(owner.0).unwrap().0, "Save document");
        drop(popup);
        assert!(modal_window(owner.0).is_none());
    }
}
