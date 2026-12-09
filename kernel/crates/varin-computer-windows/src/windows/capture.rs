//! GDI capture with WIC encoding. COM initialization belongs to the calling
//! capture worker; this module never constructs UI Automation objects.
use crate::protocol::{Failure, Rect, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    ffi::c_void,
    mem::{size_of, ManuallyDrop},
    ptr,
};
use windows::{
    core::PWSTR,
    Win32::{
        Foundation::{HGLOBAL, HWND},
        Graphics::{Gdi::*, Imaging::*},
        Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
        System::{
            Com::{
                CoCreateInstance,
                StructuredStorage::{CreateStreamOnHGlobal, PROPBAG2},
                CLSCTX_INPROC_SERVER, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
            },
            SystemInformation::GetSystemTime,
            Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_R4},
        },
        UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
            SM_YVIRTUALSCREEN,
        },
    },
};

struct ScreenDc(HDC);
impl Drop for ScreenDc {
    fn drop(&mut self) {
        unsafe {
            ReleaseDC(None, self.0);
        }
    }
}

/// Owns a top-down 32-bit DIB, its memory DC, and the object it replaced.
/// Deselect the bitmap before deletion, including on every error path.
struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut c_void,
    width: u32,
    height: u32,
    len: usize,
}
impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            if !self.previous.0.is_null() {
                SelectObject(self.dc, self.previous);
            }
            if !self.bitmap.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            }
            if !self.dc.0.is_null() {
                let _ = DeleteDC(self.dc);
            }
        }
    }
}
impl Surface {
    fn new(bounds: Rect) -> Result<Self> {
        if !bounds.valid()
            || bounds.width.round() > i32::MAX as f64
            || bounds.height.round() > i32::MAX as f64
            || bounds.x.round() < i32::MIN as f64
            || bounds.x.round() > i32::MAX as f64
            || bounds.y.round() < i32::MIN as f64
            || bounds.y.round() > i32::MAX as f64
        {
            return Err(Failure::new(
                "capture-failed",
                "Capture bounds cannot be represented by Windows GDI",
            ));
        }
        let width = bounds.width.round() as u32;
        let height = bounds.height.round() as u32;
        // WIC's buffer length and stride are u32. Reject arithmetic overflow,
        // rather than imposing an arbitrary desktop-size limit.
        let len = width
            .checked_mul(4)
            .and_then(|stride| stride.checked_mul(height))
            .filter(|len| *len > 0)
            .ok_or_else(|| {
                Failure::new(
                    "capture-failed",
                    "Capture dimensions exceed the native image buffer format",
                )
            })? as usize;
        unsafe {
            let dc = CreateCompatibleDC(None);
            if dc.0.is_null() {
                return Err(windows::core::Error::from_thread().into());
            }
            let mut surface = Self {
                dc,
                bitmap: HBITMAP::default(),
                previous: HGDIOBJ::default(),
                bits: ptr::null_mut(),
                width,
                height,
                len,
            };
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            surface.bitmap =
                CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut surface.bits, None, 0)?;
            if surface.bits.is_null() {
                return Err(Failure::new(
                    "capture-failed",
                    "Windows did not allocate a capture bitmap",
                ));
            }
            surface.previous = SelectObject(dc, HGDIOBJ(surface.bitmap.0));
            if surface.previous.0.is_null() || surface.previous.0 as isize == -1 {
                surface.previous = HGDIOBJ::default();
                return Err(windows::core::Error::from_thread().into());
            }
            ptr::write_bytes(surface.bits, 0, len);
            Ok(surface)
        }
    }
    fn pixels(&self) -> &[u8] {
        // GDI must finish writing the DIB before the CPU or WIC reads it.
        unsafe {
            let _ = GdiFlush();
            std::slice::from_raw_parts(self.bits.cast(), self.len)
        }
    }
    fn screen_copy(&self, bounds: Rect) -> Result<()> {
        unsafe {
            let screen = ScreenDc(GetDC(None));
            if screen.0 .0.is_null() {
                return Err(windows::core::Error::from_thread().into());
            }
            BitBlt(
                self.dc,
                0,
                0,
                self.width as i32,
                self.height as i32,
                Some(screen.0),
                bounds.x.round() as i32,
                bounds.y.round() as i32,
                SRCCOPY | CAPTUREBLT,
            )?;
        }
        Ok(())
    }
    fn encode(&self, jpeg_quality: Option<f64>) -> Result<Vec<u8>> {
        unsafe {
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let source = factory.CreateBitmapFromMemory(
                self.width,
                self.height,
                &GUID_WICPixelFormat32bppBGR,
                self.width * 4,
                self.pixels(),
            )?;
            let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
            let container = if jpeg_quality.is_some() {
                GUID_ContainerFormatJpeg
            } else {
                GUID_ContainerFormatPng
            };
            let encoder = factory.CreateEncoder(&container, ptr::null())?;
            encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
            let mut frame = None;
            let mut options = None;
            encoder.CreateNewFrame(&mut frame, &mut options)?;
            if let (Some(quality), Some(options)) = (jpeg_quality, options.as_ref()) {
                let mut name: Vec<u16> = "ImageQuality\0".encode_utf16().collect();
                let property = PROPBAG2 {
                    pstrName: PWSTR(name.as_mut_ptr()),
                    ..Default::default()
                };
                let value = VARIANT {
                    Anonymous: VARIANT_0 {
                        Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                            vt: VT_R4,
                            Anonymous: VARIANT_0_0_0 {
                                fltVal: (quality.clamp(0.0, 100.0) / 100.0) as f32,
                            },
                            ..Default::default()
                        }),
                    },
                };
                options.Write(1, &property, &value)?;
            }
            let frame = frame.ok_or_else(|| {
                Failure::new("capture-failed", "WIC returned no image encoder frame")
            })?;
            frame.Initialize(options.as_ref())?;
            frame.SetSize(self.width, self.height)?;
            let mut format = GUID_WICPixelFormat24bppBGR;
            frame.SetPixelFormat(&mut format)?;
            let converter = factory.CreateFormatConverter()?;
            converter.Initialize(
                &source,
                &format,
                WICBitmapDitherTypeNone,
                None,
                0.0,
                WICBitmapPaletteTypeCustom,
            )?;
            frame.WriteSource(&converter, ptr::null())?;
            frame.Commit()?;
            encoder.Commit()?;
            let mut stat = STATSTG::default();
            stream.Stat(&mut stat, STATFLAG_NONAME)?;
            let size = u32::try_from(stat.cbSize).map_err(|_| {
                Failure::new(
                    "capture-failed",
                    "Encoded image exceeds the native stream format",
                )
            })?;
            let mut bytes = vec![0; size as usize];
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut read = 0;
            stream
                .Read(bytes.as_mut_ptr().cast(), size, Some(&mut read))
                .ok()?;
            if read != size {
                return Err(Failure::new(
                    "capture-failed",
                    "WIC image stream ended before the complete image",
                ));
            }
            Ok(bytes)
        }
    }
}

fn blank(pixels: &[u8], width: u32, height: u32) -> bool {
    [
        (0, 0),
        (5.min(width - 1), 5.min(height - 1)),
        (width.saturating_sub(6), height.saturating_sub(6)),
    ]
    .iter()
    .all(|&(x, y)| {
        let at = (y as usize * width as usize + x as usize) * 4;
        pixels[at..at + 3].iter().all(|value| *value <= 12)
    })
}

pub fn window(hwnd: HWND, bounds: Rect) -> Result<Value> {
    let surface = Surface::new(bounds)?;
    let rendered = !hwnd.0.is_null()
        && unsafe { PrintWindow(hwnd, surface.dc, PRINT_WINDOW_FLAGS(2)).as_bool() };
    let source = if rendered && !blank(surface.pixels(), surface.width, surface.height) {
        "window"
    } else {
        surface.screen_copy(bounds)?;
        "screen"
    };
    Ok(
        json!({"screenshotPngBase64":STANDARD.encode(surface.encode(None)?), "screenshotSource":source}),
    )
}

pub fn desktop(quality: f64) -> Result<Value> {
    if !quality.is_finite() {
        return Err(Failure::new(
            "invalid-request",
            "JPEG quality must be finite",
        ));
    }
    let bounds = unsafe {
        Rect {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN) as f64,
            y: GetSystemMetrics(SM_YVIRTUALSCREEN) as f64,
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN) as f64,
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN) as f64,
        }
    };
    let surface = Surface::new(bounds)?;
    surface.screen_copy(bounds)?;
    // Retain the prior PNG fallback if the system's JPEG codec is unavailable.
    let (bytes, mime) = match surface.encode(Some(quality)) {
        Ok(bytes) => (bytes, "image/jpeg"),
        Err(_) => (surface.encode(None)?, "image/png"),
    };
    let time = unsafe { GetSystemTime() };
    let captured_at = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        time.wYear,
        time.wMonth,
        time.wDay,
        time.wHour,
        time.wMinute,
        time.wSecond,
        time.wMilliseconds
    );
    Ok(
        json!({"mime":mime,"base64":STANDARD.encode(bytes),"bounds":bounds,"capturedAt":captured_at}),
    )
}
