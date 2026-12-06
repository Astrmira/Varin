// Native presentation and streamed 7-Zip progress for the x86 Unicode NSIS host.
// Installation, upgrades, UAC, registry entries and shortcuts remain NSIS-owned.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <uxtheme.h>
#include <dwmapi.h>
#include <objidl.h>
#include <gdiplus.h>
#include <shellapi.h>
#include <propsys.h>
#include <propkey.h>
#include <propvarutil.h>
#include <string>
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cwchar>
#include <iterator>
#include "installer-brand.h"
#include "installer-art.h"

struct Stack { Stack* next; wchar_t text[1]; };
struct Call {
  int size; Stack** stack;
  std::wstring pop() {
    if (!*stack) return {};
    Stack* entry = *stack;
    std::wstring value(entry->text);
    *stack = entry->next;
    GlobalFree(entry);
    return value;
  }
  void push(const std::wstring& value) {
    auto* entry = static_cast<Stack*>(GlobalAlloc(GPTR, sizeof(Stack) + size * sizeof(wchar_t)));
    if (!entry) return;
    lstrcpynW(entry->text, value.c_str(), size);
    entry->next = *stack; *stack = entry;
  }
};
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};
static COLORREF background, foreground, muted, surface, primary, onPrimary;
static HBRUSH backgroundBrush, surfaceBrush, frameBrush;
static HFONT bodyFont, titleFont, headingFont, captionFont, monoFont, emphasisFont;
static HWND installerWindow;
static std::wstring versionLabel, platformLabel, frameLabel;
static COLORREF frameColor, borderColor;
static bool darkMode, highContrast, animate;
static constexpr int windowWidth = 762, windowHeight = 450, titlebarHeight = 44, footerTop = 385;
static constexpr int IDFRAMEMINIMIZE = 9103, IDFRAMECLOSE = 9104;
static constexpr int IDBACK = 3;
static constexpr int IDTITLE = 9001, IDDESCRIPTION = 9002, IDPERCENT = 9003, IDPROGRESS = 9004, IDLOG = 9010, IDLOGTITLE = 9011,
                     IDCOPY = 9012, IDDETAILS = 9013, IDERROR = 9014, IDSTEP = 9020;
static constexpr UINT stepMessage = WM_APP + 32, errorMessage = WM_APP + 33, progressMessage = WM_APP + 34;
enum InstallStep : unsigned { Removing, Extracting, Finalizing, WorkspaceComponent, Finished };
struct ProgressView {
  std::wstring showDetails, hideDetails, failure;
  unsigned count = 0, step = 0;
  int percent = 0;
  bool details = false, upgrade = false;
  int entryChars = 0;
};
static std::atomic<bool> awaitingRetry{false};
static std::atomic<int> retryDecision{-1};
static Handle retrySignal;
static int scale = 100;
static int px(int value) { return MulDiv(value, scale, 100); }
struct BufferedPaint {
  HDC dc;
  HDC target, buffer;
  HBITMAP bitmap;
  HGDIOBJ original = nullptr;
  RECT dirty;

  BufferedPaint(HDC target, const RECT& bounds, RECT dirty)
    : dc(target), target(target), buffer(CreateCompatibleDC(target)),
      bitmap(buffer ? CreateCompatibleBitmap(target, bounds.right, bounds.bottom) : nullptr), dirty(dirty) {
    if (bitmap) { original = SelectObject(buffer, bitmap); dc = buffer; }
  }
  ~BufferedPaint() {
    if (bitmap) {
      BitBlt(target, dirty.left, dirty.top, dirty.right-dirty.left, dirty.bottom-dirty.top,
             buffer, dirty.left, dirty.top, SRCCOPY);
      SelectObject(buffer, original);
      DeleteObject(bitmap);
    }
    if (buffer) DeleteDC(buffer);
  }
};
template <typename Draw>
static void paintWindow(HWND window, Draw draw) {
  PAINTSTRUCT paint{};
  const HDC target = BeginPaint(window, &paint);
  if (!IsRectEmpty(&paint.rcPaint)) {
    RECT bounds;
    GetClientRect(window, &bounds);
    BufferedPaint frame(target, bounds, paint.rcPaint);
    draw(frame.dc, bounds);
  }
  EndPaint(window, &paint);
}
static void taskbarIdentity(HWND window, const std::wstring& id, const std::wstring& name, const std::wstring& executable) {
  const HRESULT initialized=CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);
  IPropertyStore* store=nullptr;
  if(SUCCEEDED(SHGetPropertyStoreForWindow(window,IID_PPV_ARGS(&store)))) {
    const std::wstring command=L"\""+executable+L"\"", icon=executable+L",0";
    const PROPERTYKEY keys[]{PKEY_AppUserModel_RelaunchCommand,PKEY_AppUserModel_RelaunchDisplayNameResource,
                             PKEY_AppUserModel_RelaunchIconResource,PKEY_AppUserModel_ID};
    const wchar_t* values[]{command.c_str(),name.c_str(),icon.c_str(),id.c_str()};
    for(size_t i=0;i<std::size(keys);++i) {
      PROPVARIANT value{};
      if(SUCCEEDED(InitPropVariantFromString(values[i],&value))) {
        store->SetValue(keys[i],value); PropVariantClear(&value);
      }
    }
    store->Release();
  }
  if(SUCCEEDED(initialized)) CoUninitialize();
}
static void clearTaskbarIdentity(HWND window) {
  IPropertyStore* store=nullptr;
  if(SUCCEEDED(SHGetPropertyStoreForWindow(window,IID_PPV_ARGS(&store)))) {
    PROPVARIANT empty{};
    for(const auto& key : {PKEY_AppUserModel_ID,PKEY_AppUserModel_RelaunchCommand,
                          PKEY_AppUserModel_RelaunchDisplayNameResource,PKEY_AppUserModel_RelaunchIconResource})
      store->SetValue(key,empty);
    store->Release();
  }
}
static Gdiplus::Color ink(COLORREF value) { return Gdiplus::Color(255, GetRValue(value), GetGValue(value), GetBValue(value)); }
static COLORREF mix(COLORREF a, COLORREF b, int amount) {
  return RGB((GetRValue(a)*(100-amount)+GetRValue(b)*amount)/100,
             (GetGValue(a)*(100-amount)+GetGValue(b)*amount)/100,
             (GetBValue(a)*(100-amount)+GetBValue(b)*amount)/100);
}
static void rounded(HDC dc, RECT rect, COLORREF fill, int radius) {
  Gdiplus::Graphics graphics(dc); graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  Gdiplus::GraphicsPath path;
  const float x=static_cast<float>(rect.left), y=static_cast<float>(rect.top);
  const float w=static_cast<float>(rect.right-rect.left-1), h=static_cast<float>(rect.bottom-rect.top-1);
  const float d=static_cast<float>(px(radius*2));
  path.AddArc(x,y,d,d,180,90); path.AddArc(x+w-d,y,d,d,270,90);
  path.AddArc(x+w-d,y+h-d,d,d,0,90); path.AddArc(x,y+h-d,d,d,90,90); path.CloseFigure();
  Gdiplus::SolidBrush brush(ink(fill)); graphics.FillPath(&brush,&path);
}
static void brand(HDC dc, int x, int y, int size) {
  Gdiplus::Graphics graphics(dc);
  graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  installer_art::mark(graphics, static_cast<float>(px(x)), static_cast<float>(px(y)),
                      static_cast<float>(px(size)), ink(foreground), ink(mix(foreground,background,32)));
}
static void label(HDC dc, const wchar_t* text, HFONT font, COLORREF textColor, RECT rect, UINT flags) {
  auto old=SelectObject(dc,font); SetBkMode(dc,TRANSPARENT); SetTextColor(dc,textColor);
  DrawTextW(dc,text,-1,&rect,flags|DT_SINGLELINE|DT_VCENTER); SelectObject(dc,old);
}
static LRESULT CALLBACK buttonProc(HWND window, UINT message, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
  if (message == WM_ERASEBKGND) return 1;
  // NSIS reapplies the default-button style after page callbacks; keep its behavior
  // while retaining the installer palette instead of restoring classic white chrome.
  if (message == BM_SETSTYLE) wp = (wp & ~BS_TYPEMASK) | BS_OWNERDRAW;
  // The engine updates navigation after page callbacks. Keep its unused Back
  // button hidden through those updates, rather than exposing the old layout.
  if(message==WM_WINDOWPOSCHANGING && GetParent(window)==installerWindow && GetDlgCtrlID(window)==IDBACK) {
    auto* position=reinterpret_cast<WINDOWPOS*>(lp);
    position->flags=(position->flags & ~SWP_SHOWWINDOW)|SWP_HIDEWINDOW;
  }
  if (message == WM_MOUSEMOVE && !GetPropW(window,L"VarinHot")) {
    SetPropW(window,L"VarinHot",reinterpret_cast<HANDLE>(1));
    TRACKMOUSEEVENT track{sizeof(track),TME_LEAVE,window,0}; TrackMouseEvent(&track);
    InvalidateRect(window,nullptr,FALSE);
  }
  if (message == WM_MOUSELEAVE) { RemovePropW(window,L"VarinHot"); InvalidateRect(window,nullptr,FALSE); }
  if (message == WM_SETCURSOR && GetPropW(window,L"VarinLink")) { SetCursor(LoadCursor(nullptr,IDC_HAND)); return TRUE; }
  if (message == WM_NCDESTROY) RemoveWindowSubclass(window, buttonProc, 1);
  return DefSubclassProc(window, message, wp, lp);
}
static LRESULT CALLBACK choiceProc(HWND window, UINT message, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
  if(message==WM_ERASEBKGND) return 1;
  if(message==WM_PAINT) {
    paintWindow(window, [window](HDC dc, RECT rect) {
    FillRect(dc,&rect,backgroundBrush);
    const bool checked=SendMessageW(window,BM_GETCHECK,0,0)==BST_CHECKED;
    const auto type=GetWindowLongPtrW(window,GWL_STYLE)&BS_TYPEMASK;
    const bool radio=type==BS_AUTORADIOBUTTON || type==BS_RADIOBUTTON;
    const float y=(rect.bottom-px(16))/2.0f;
    Gdiplus::Graphics graphics(dc); graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    Gdiplus::Pen border(ink(checked?primary:muted),static_cast<float>(px(1)));
    Gdiplus::SolidBrush fill(ink(checked?primary:background));
    if(radio) {
      graphics.DrawEllipse(&border,static_cast<float>(px(1)),y,static_cast<float>(px(16)),static_cast<float>(px(16)));
      if(checked) graphics.FillEllipse(&fill,static_cast<float>(px(5)),y+px(4),static_cast<float>(px(8)),static_cast<float>(px(8)));
    } else {
      RECT box{px(1),static_cast<LONG>(y),px(18),static_cast<LONG>(y)+px(17)};
      rounded(dc,box,checked?primary:muted,4);
      if(!checked) { InflateRect(&box,-px(1),-px(1)); rounded(dc,box,background,3); }
      else {
        Gdiplus::Pen tick(ink(onPrimary),px(1)*1.5f);
        Gdiplus::PointF points[]{{static_cast<float>(px(5)),y+px(8)},{static_cast<float>(px(8)),y+px(11)},{static_cast<float>(px(14)),y+px(5)}};
        graphics.DrawLines(&tick,points,3);
      }
    }
    wchar_t text[1024]{}; GetWindowTextW(window,text,1024); rect.left=px(28);
    label(dc,text,bodyFont,IsWindowEnabled(window)?foreground:muted,rect,DT_LEFT);
    if(GetFocus()==window && !(SendMessageW(window,WM_QUERYUISTATE,0,0)&UISF_HIDEFOCUS)) { InflateRect(&rect,-px(2),-px(4)); DrawFocusRect(dc,&rect); }
    });
    return 0;
  }
  if(message==WM_NCDESTROY) RemoveWindowSubclass(window,choiceProc,1);
  const auto result=DefSubclassProc(window,message,wp,lp);
  if(message==BM_SETCHECK || message==BM_SETSTATE || message==WM_SETFOCUS || message==WM_KILLFOCUS || message==WM_ENABLE)
    InvalidateRect(window,nullptr,FALSE);
  return result;
}
static LRESULT CALLBACK editProc(HWND window, UINT message, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
  if(message==WM_NCCALCSIZE) {
    RECT* rect=wp?&reinterpret_cast<NCCALCSIZE_PARAMS*>(lp)->rgrc[0]:reinterpret_cast<RECT*>(lp);
    InflateRect(rect,-px(10),-px(7)); return 0;
  }
  if(message==WM_NCPAINT) {
    HDC dc=GetWindowDC(window); RECT rect; GetWindowRect(window,&rect); OffsetRect(&rect,-rect.left,-rect.top);
    // Leave the EDIT client pixels alone; Windows owns text, selection and IME.
    RECT client; GetClientRect(window,&client); ExcludeClipRect(dc,px(10),px(7),px(10)+client.right,px(7)+client.bottom);
    FillRect(dc,&rect,backgroundBrush); rounded(dc,rect,GetFocus()==window?muted:surface,8);
    InflateRect(&rect,-px(1),-px(1)); rounded(dc,rect,surface,7); ReleaseDC(window,dc); return 0;
  }
  if(message==WM_NCDESTROY) RemoveWindowSubclass(window,editProc,1);
  auto result=DefSubclassProc(window,message,wp,lp);
  if(message==WM_SETFOCUS || message==WM_KILLFOCUS) RedrawWindow(window,nullptr,nullptr,RDW_FRAME|RDW_INVALIDATE);
  return result;
}
static ProgressView* progressView(HWND page) {
  return reinterpret_cast<ProgressView*>(GetPropW(page, L"VarinProgressView"));
}
static LRESULT CALLBACK progressProc(HWND window, UINT message, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
  if(message==WM_ERASEBKGND) return 1;
  if(message==WM_PAINT) {
    paintWindow(window, [window](HDC dc, RECT rect) {
      FillRect(dc,&rect,backgroundBrush);
      rounded(dc,rect,borderColor,3);
      const auto* view = progressView(GetParent(window));
      rect.right = view ? MulDiv(rect.right, view->percent, 100) : 0;
      if (rect.right >= px(7)) rounded(dc,rect,primary,3);
      else if (rect.right > 0) {
        SetDCBrushColor(dc, primary);
        InflateRect(&rect, 0, -1);
        FillRect(dc, &rect, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
      }
    });
    return 0;
  }
  if(message==WM_NCDESTROY) RemoveWindowSubclass(window,progressProc,1);
  return DefSubclassProc(window,message,wp,lp);
}
static BOOL CALLBACK hideChrome(HWND child, LPARAM parent) {
  if (GetParent(child) != reinterpret_cast<HWND>(parent)) return TRUE;
  const int id = GetDlgCtrlID(child);
  wchar_t type[64]{}; GetClassNameW(child, type, 64);
  if (id != IDOK && id != IDCANCEL && id != IDFRAMEMINIMIZE && id != IDFRAMECLOSE && id != 1018 && wcscmp(type, L"#32770"))
    ShowWindow(child, SW_HIDE);
  return TRUE;
}
static COLORREF color(const std::wstring& value) {
  unsigned long rgb = wcstoul(value.c_str(), nullptr, 16);
  return RGB((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255);
}
static void move(HWND window, int x, int y, int width, int height) {
  if (window) SetWindowPos(window, nullptr, px(x), px(y), px(width), px(height), SWP_NOZORDER | SWP_NOACTIVATE);
}
static void layoutFooter(HWND parent, bool showPrimary) {
  constexpr int right = windowWidth - 30, y = footerTop + 15, height = 34;
  // Leave room for longer fallback labels such as "Uninstall and delete data".
  constexpr int primaryWidth = 158, cancelWidth = 88, gap = 8;
  move(GetDlgItem(parent, IDOK), right - primaryWidth, y, primaryWidth, height);
  const int cancelRight = showPrimary ? right - primaryWidth - gap : right;
  move(GetDlgItem(parent, IDCANCEL), cancelRight - cancelWidth, y, cancelWidth, height);
}
static std::wstring windowText(HWND window);
static void setShown(HWND page, int id, bool visible) {
  ShowWindow(GetDlgItem(page, id), visible ? SW_SHOW : SW_HIDE);
}
static void positionPage(HWND page) {
  SetWindowLongPtrW(page, GWL_STYLE, GetWindowLongPtrW(page, GWL_STYLE) | WS_CLIPCHILDREN | WS_CLIPSIBLINGS);
  SetWindowPos(page, HWND_BOTTOM, 0, px(titlebarHeight), px(windowWidth),
               px(windowHeight - titlebarHeight), SWP_NOACTIVATE);
}
static int installPercent(const ProgressView& view, unsigned step, int percent) {
  if (view.count == 1) return percent;
  const int extractionStart = view.upgrade ? 30 : 0;
  const int finalizationStart = view.count > WorkspaceComponent ? 90 : 95;
  switch (step) {
    case Removing: return MulDiv(extractionStart, percent, 100);
    case Extracting: return extractionStart + MulDiv(finalizationStart-extractionStart, percent, 100);
    case Finalizing: return finalizationStart;
    case WorkspaceComponent: return 95;
    case Finished: return 100;
  }
  return view.percent;
}
static void setProgress(HWND page, ProgressView& view, int percent) {
  if (percent == view.percent) return;
  view.percent = percent;
  SetDlgItemTextW(page, IDPERCENT, (std::to_wstring(percent) + L"%").c_str());
  HWND bar = GetDlgItem(page, IDPROGRESS);
  SendMessageW(bar, PBM_SETPOS, percent, 0);
  InvalidateRect(bar, nullptr, FALSE);
}
static void refreshLog(HWND page, const ProgressView& view) {
  if (!view.details) return;
  const HWND target = GetDlgItem(page, IDLOG), source = GetDlgItem(page, 1016);
  std::wstring body;
  const int count = ListView_GetItemCount(source);
  std::wstring entry(view.entryChars, L'\0');
  for (int i = 0; i < count; ++i) {
    entry[0] = L'\0';
    ListView_GetItemText(source, i, 0, entry.data(), view.entryChars);
    if (entry[0]) { body += entry.c_str(); body += L"\r\n"; }
  }
  if (!view.failure.empty()) { body += L"\r\n"; body += view.failure; }
  if (body != windowText(target)) {
    SetWindowTextW(target, body.c_str());
    SendMessageW(target, EM_SETSEL, static_cast<WPARAM>(body.size()), static_cast<LPARAM>(body.size()));
    SendMessageW(target, EM_SCROLLCARET, 0, 0);
  }
}
static void showLog(HWND page, ProgressView& view, bool expanded) {
  view.details = expanded;
  for (const int id : {IDLOGTITLE, IDCOPY, IDLOG}) setShown(page, id, expanded);
  SetWindowTextW(GetDlgItem(page, IDDETAILS), (expanded ? view.hideDetails : view.showDetails).c_str());
  if (expanded) { refreshLog(page, view); SetTimer(page, 5, 500, nullptr); }
  else KillTimer(page, 5);
  RECT canvas{px(428), px(28), px(730), px(288)};
  InvalidateRect(page, &canvas, FALSE);
}
static void copyLog(HWND page) {
  HWND edit = GetDlgItem(page, IDLOG);
  SendMessageW(edit, EM_SETSEL, 0, -1);
  SendMessageW(edit, WM_COPY, 0, 0);
  SendMessageW(edit, EM_SETSEL, -1, 0);
}
static void animateArt(HWND page, int destination) {
  const auto previous = static_cast<int>(reinterpret_cast<INT_PTR>(GetPropW(page, L"VarinArtOffset")));
  if (previous == destination) return;
  SetPropW(page, L"VarinArtFrom", reinterpret_cast<HANDLE>(static_cast<INT_PTR>(previous)));
  SetPropW(page, L"VarinArtOffset", reinterpret_cast<HANDLE>(static_cast<INT_PTR>(destination)));
  if (animate) {
    SetPropW(page, L"VarinArtTime", reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(GetTickCount() | 1)));
    SetTimer(page, 6, 16, nullptr);
  }
  InvalidateRect(page, nullptr, FALSE);
}
static void paintPage(HDC dc, HWND page, const RECT& rect) {
  RECT footer = rect;
  footer.top = px(footerTop - titlebarHeight);
  FillRect(dc, &footer, frameBrush);
  RECT line = footer; line.bottom = line.top + 1;
  SetDCBrushColor(dc, borderColor);
  FillRect(dc, &line, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
  const auto* progress = progressView(page);
  if (!progress || !progress->details) {
    float offset = static_cast<float>(reinterpret_cast<INT_PTR>(GetPropW(page, L"VarinArtOffset")));
    const auto started = static_cast<DWORD>(reinterpret_cast<UINT_PTR>(GetPropW(page, L"VarinArtTime")));
    if (started) {
      const float t = std::min(1.f, static_cast<float>((GetTickCount() | 1) - started) / 260.f);
      const float from = static_cast<float>(reinterpret_cast<INT_PTR>(GetPropW(page, L"VarinArtFrom")));
      offset += (from - offset) * (1.f - t) * (1.f - t);
    }
    installer_art::paint(dc, scale / 100.f, darkMode, offset, highContrast);
  } else {
    RECT canvas{px(428),px(28),px(731),px(289)};
    rounded(dc, canvas, borderColor, 9);
    InflateRect(&canvas, -1, -1);
    rounded(dc, canvas, surface, 8);
  }
  label(dc, versionLabel.c_str(), monoFont, muted, {px(428),px(293),px(510),px(317)}, DT_LEFT);
  label(dc, platformLabel.c_str(), monoFont, muted, {px(535),px(293),px(730),px(317)}, DT_RIGHT);
  if (const auto card = reinterpret_cast<INT_PTR>(GetPropW(page,L"VarinDestination"))) {
    const int y = static_cast<int>(card);
    RECT destination{px(30),px(y),px(392),px(y+81)};
    rounded(dc, destination, borderColor, 9);
    InflateRect(&destination, -1, -1);
    rounded(dc, destination, surface, 8);
    const RECT icon{px(43),px(y+13),px(75),px(y+45)};
    rounded(dc, icon, mix(surface,primary,14), 6);
    Gdiplus::Graphics graphics(dc);
    graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    Gdiplus::Pen pen(ink(primary), static_cast<float>(px(1)));
    Gdiplus::GraphicsPath folder;
    installer_art::shape(folder, static_cast<float>(px(52)), static_cast<float>(px(y+26)),
                         static_cast<float>(px(14)), static_cast<float>(px(9)), static_cast<float>(px(2)));
    graphics.DrawPath(&pen, &folder);
    graphics.DrawLine(&pen,px(52),px(y+26),px(52),px(y+23));
    graphics.DrawLine(&pen,px(52),px(y+23),px(57),px(y+23));
    graphics.DrawLine(&pen,px(57),px(y+23),px(60),px(y+26));
  }
  if (progress && progress->failure.empty()) {
    for (unsigned i = 0; i < progress->count; ++i) {
      const auto y = 127 + static_cast<int>(i) * 27;
      RECT marker{px(30),px(y),px(47),px(y+17)};
      rounded(dc, marker, i == progress->step ? primary : borderColor, 8);
      InflateRect(&marker,-1,-1);
      rounded(dc, marker, i < progress->step ? mix(background,primary,18) : background, 7);
      if (i < progress->step) label(dc, L"✓", captionFont, primary, marker, DT_CENTER);
      else if (i == progress->step) {
        RECT dot{px(36),px(y+6),px(41),px(y+11)};
        rounded(dc, dot, primary, 2);
      }
    }
  }
  if (GetPropW(page, L"VarinComplete")) {
    RECT mark{px(30),px(74),px(64),px(108)};
    const auto green = highContrast ? primary : darkMode ? RGB(161,214,188) : RGB(56,113,92);
    rounded(dc, mark, mix(background,green,16), 16);
    label(dc,L"✓",emphasisFont,green,mark,DT_CENTER);
  }
}
static LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
  // The entire popup is client-owned in both forms of client-size calculation.
  if (window==installerWindow && message==WM_NCCALCSIZE) return 0;
  if (window==installerWindow && message==WM_NCLBUTTONDBLCLK && wp==HTCAPTION) return 0;
  if (window==installerWindow && message==WM_NCHITTEST) {
    POINT point{static_cast<short>(LOWORD(lp)),static_cast<short>(HIWORD(lp))}; ScreenToClient(window,&point);
    return point.y<px(titlebarHeight) && point.x<px(windowWidth-88) ? HTCAPTION : HTCLIENT;
  }
  if (window==installerWindow && message==WM_COMMAND && LOWORD(wp)==IDFRAMEMINIMIZE) { ShowWindow(window,SW_MINIMIZE); return 0; }
  if (window==installerWindow && message==WM_COMMAND && LOWORD(wp)==IDFRAMECLOSE) { PostMessageW(window,WM_CLOSE,0,0); return 0; }
  if (awaitingRetry && message == WM_COMMAND && (LOWORD(wp) == IDOK || LOWORD(wp) == IDCANCEL)) {
    retryDecision = LOWORD(wp) == IDOK ? 1 : 0;
    SetEvent(retrySignal.value);
    return 0;
  }
  if (awaitingRetry && message == WM_CLOSE) { retryDecision = 0; SetEvent(retrySignal.value); return 0; }
  if (window == installerWindow && GetPropW(window, L"VarinFinished") &&
      (message == WM_CLOSE || (message == WM_COMMAND && LOWORD(wp) == IDCANCEL))) {
    SetPropW(window, L"VarinSkipLaunch", reinterpret_cast<HANDLE>(1));
    return SendMessageW(window, WM_COMMAND, MAKEWPARAM(IDOK, BN_CLICKED),
                        reinterpret_cast<LPARAM>(GetDlgItem(window, IDOK)));
  }
  if (auto* view = progressView(window)) {
    if (message == stepMessage) {
      view->step = static_cast<unsigned>(wp);
      if (view->step < view->count) {
        const auto title = windowText(GetDlgItem(window, IDSTEP + static_cast<int>(view->step)));
        SetWindowTextW(GetDlgItem(window, IDDESCRIPTION), title.c_str());
      }
      setProgress(window, *view, view->step == Finished ? 100 : installPercent(*view, view->step, 0));
      const RECT markers{px(30), px(127), px(48), px(127 + static_cast<int>(view->count) * 27)};
      InvalidateRect(window, &markers, FALSE);
      refreshLog(window, *view);
      return 0;
    }
    if (message == progressMessage) {
      if (view->step == wp && lp >= 0 && lp <= 100) {
        const auto percent = installPercent(*view, view->step, static_cast<int>(lp));
        if (percent > view->percent) setProgress(window, *view, percent);
      }
      return 0;
    }
    if (message == errorMessage) {
      const auto* failure = reinterpret_cast<const std::wstring*>(lp);
      view->failure = failure ? *failure : L"";
      for (unsigned i = 0; i < view->count; ++i) setShown(window, IDSTEP + static_cast<int>(i), !failure);
      for (const int id : {IDPROGRESS, IDPERCENT, IDDESCRIPTION}) setShown(window, id, !failure);
      setShown(window, IDERROR, failure != nullptr);
      SetWindowTextW(GetDlgItem(window, IDERROR), view->failure.c_str());
      InvalidateRect(window, nullptr, FALSE);
      refreshLog(window, *view);
      return 0;
    }
    if (message == WM_COMMAND && LOWORD(wp) == IDDETAILS) { showLog(window, *view, !view->details); return 0; }
    if (message == WM_COMMAND && LOWORD(wp) == IDCOPY) { copyLog(window); return 0; }
    if (message == WM_TIMER && wp == 5) { refreshLog(window, *view); return 0; }
  }
  if (message == WM_TIMER && wp == 6) {
    const auto started = static_cast<DWORD>(reinterpret_cast<UINT_PTR>(GetPropW(window, L"VarinArtTime")));
    if ((GetTickCount() | 1) - started >= 260) { KillTimer(window, 6); RemovePropW(window, L"VarinArtTime"); }
    RECT canvas{px(428), px(28), px(731), px(289)};
    InvalidateRect(window, &canvas, FALSE);
    return 0;
  }
  if (message == WM_ERASEBKGND && (window == installerWindow || GetPropW(window,L"VarinScene"))) return 1;
  if (message==WM_PAINT) {
    if (window != installerWindow && !GetPropW(window,L"VarinScene")) return DefSubclassProc(window, message, wp, lp);
    paintWindow(window, [window](HDC dc, const RECT& rect) {
      FillRect(dc, &rect, backgroundBrush);
      if (window==installerWindow) {
        RECT header = rect; header.bottom = px(titlebarHeight);
        FillRect(dc, &header, frameBrush);
        SetDCBrushColor(dc, borderColor);
        header.top = header.bottom - 1;
        FillRect(dc, &header, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        brand(dc, 24, 22, 21);
        label(dc, frameLabel.c_str(), captionFont, foreground, {px(43),0,px(420),px(titlebarHeight)}, DT_LEFT);
      } else paintPage(dc, window, rect);
    });
    return 0;
  }
  if (message == WM_CTLCOLORSTATIC || message == WM_CTLCOLORBTN || message == WM_CTLCOLORDLG ||
      message == WM_CTLCOLOREDIT || message == WM_CTLCOLORLISTBOX) {
    HDC dc = reinterpret_cast<HDC>(wp);
    const auto control = reinterpret_cast<HWND>(lp);
    const bool edit = message == WM_CTLCOLOREDIT || message == WM_CTLCOLORLISTBOX || GetPropW(control,L"VarinCard") ||
      GetDlgCtrlID(control) == IDLOG || GetDlgCtrlID(control) == IDLOGTITLE || GetDlgCtrlID(control) == IDERROR;
    SetTextColor(dc, GetPropW(control,L"VarinMuted") || GetDlgCtrlID(control)==IDLOG ? muted : foreground);
    SetBkColor(dc, edit ? surface : background);
    return reinterpret_cast<LRESULT>(edit ? surfaceBrush : backgroundBrush);
  }
  if (message == WM_DRAWITEM) {
    auto* item = reinterpret_cast<DRAWITEMSTRUCT*>(lp);
    if (item->CtlType == ODT_STATIC && item->CtlID == IDPERCENT) {
      BufferedPaint frame(item->hDC, item->rcItem, item->rcItem);
      FillRect(frame.dc, &item->rcItem, backgroundBrush);
      label(frame.dc, windowText(item->hwndItem).c_str(), monoFont, foreground, item->rcItem, DT_RIGHT);
      return TRUE;
    }
    if (item->CtlType == ODT_BUTTON) {
      BufferedPaint frame(item->hDC, item->rcItem, item->rcItem);
      const HDC dc = frame.dc;
      const bool main = item->CtlID == IDOK;
      const bool link = GetPropW(item->hwndItem,L"VarinLink") != nullptr;
      const bool hot = GetPropW(item->hwndItem,L"VarinHot")!=nullptr;
      const bool chrome = item->CtlID==IDFRAMEMINIMIZE || item->CtlID==IDFRAMECLOSE;
      const bool inFrame = GetParent(item->hwndItem)==installerWindow || item->CtlID==IDDETAILS ||
                           GetPropW(item->hwndItem,L"VarinFooter");
      const COLORREF behind = inFrame ? frameColor :
        item->CtlID==IDCOPY || GetPropW(item->hwndItem,L"VarinCard") ? surface : background;
      COLORREF fill = main ? primary : link || chrome ? behind : borderColor;
      COLORREF text = main ? onPrimary : link ? muted : foreground;
      if (hot) { fill=mix(fill,main?background:foreground,main?8:7); text=main?onPrimary:foreground; }
      if (item->itemState & ODS_SELECTED) fill=mix(fill,foreground,12);
      if (item->itemState & ODS_DISABLED) { fill = surface; text = muted; }
      if (hot && item->CtlID==IDFRAMECLOSE && !(item->itemState&ODS_DISABLED) && !highContrast) {
        fill=RGB(186,50,58); text=RGB(255,255,255);
      }
      SetDCBrushColor(dc, behind);
      FillRect(dc,&item->rcItem,static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
      if (chrome) {
        SetDCBrushColor(dc, fill);
        FillRect(dc,&item->rcItem,static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
      } else {
        rounded(dc,item->rcItem,fill,6);
        if (!main && !link) {
          RECT inner = item->rcItem; InflateRect(&inner,-1,-1);
          rounded(dc,inner,hot ? mix(surface,foreground,7) : surface,5);
        }
      }
      if(chrome) {
        Gdiplus::Graphics graphics(dc); graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        Gdiplus::Pen pen(ink(text),static_cast<float>(px(1)));
        const float cx=(item->rcItem.right+item->rcItem.left)/2.0f,cy=(item->rcItem.bottom+item->rcItem.top)/2.0f,d=static_cast<float>(px(5));
        if(item->CtlID==IDFRAMECLOSE) { graphics.DrawLine(&pen,cx-d,cy-d,cx+d,cy+d); graphics.DrawLine(&pen,cx-d,cy+d,cx+d,cy-d); }
        else graphics.DrawLine(&pen,cx-d,cy,cx+d,cy);
      } else {
        label(dc, windowText(item->hwndItem).c_str(), main ? emphasisFont : bodyFont, text, item->rcItem, DT_CENTER);
      }
      if ((item->itemState & ODS_FOCUS) && !(item->itemState & ODS_NOFOCUSRECT)) {
        RECT focus = item->rcItem; InflateRect(&focus, -px(4), -px(4)); DrawFocusRect(dc, &focus);
      }
      return TRUE;
    }
  }
  if (message == WM_DESTROY && window==installerWindow) clearTaskbarIdentity(window);
  if (message == WM_NCDESTROY) {
    delete reinterpret_cast<ProgressView*>(RemovePropW(window, L"VarinProgressView"));
    RemoveWindowSubclass(window, windowProc, 1);
  }
  return DefSubclassProc(window, message, wp, lp);
}
static BOOL CALLBACK styleChild(HWND child, LPARAM) {
  wchar_t type[64]{}; GetClassNameW(child, type, 64);
  SendMessageW(child, WM_SETFONT, reinterpret_cast<WPARAM>(bodyFont), TRUE);
  if (wcscmp(type, L"#32770") == 0) SetWindowSubclass(child, windowProc, 1, 0);
  if (wcscmp(type, L"Button") == 0) {
    SetWindowTheme(child, L"", L"");
    LONG_PTR style = GetWindowLongPtrW(child, GWL_STYLE);
    const auto buttonType = style & BS_TYPEMASK;
    if (buttonType == BS_PUSHBUTTON || buttonType == BS_DEFPUSHBUTTON || buttonType == BS_OWNERDRAW) {
      SetWindowLongPtrW(child, GWL_STYLE, (style & ~BS_TYPEMASK) | BS_OWNERDRAW | WS_CLIPSIBLINGS);
      SetWindowSubclass(child, buttonProc, 1, 0);
      InvalidateRect(child, nullptr, FALSE);
    } else if(buttonType==BS_AUTOCHECKBOX || buttonType==BS_CHECKBOX || buttonType==BS_AUTORADIOBUTTON || buttonType==BS_RADIOBUTTON) {
      SetWindowSubclass(child,choiceProc,1,0);
    }
  } else if(wcscmp(type,L"Edit")==0 && !(GetWindowLongPtrW(child,GWL_STYLE)&ES_MULTILINE)) {
    SetWindowTheme(child,L"",L"");
    SetWindowSubclass(child,editProc,1,0);
    SetWindowLongPtrW(child,GWL_EXSTYLE,GetWindowLongPtrW(child,GWL_EXSTYLE)&~WS_EX_CLIENTEDGE);
    SetWindowPos(child,nullptr,0,0,0,0,SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER|SWP_FRAMECHANGED);
  } else if (wcscmp(type, WC_LISTVIEWW) == 0) {
    SetWindowTheme(child, L"", L"");
    ListView_SetBkColor(child, background); ListView_SetTextBkColor(child, background); ListView_SetTextColor(child, muted);
  }
  return TRUE;
}
extern "C" __declspec(dllexport) void __cdecl Theme(HWND parent, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  background = color(call.pop()); foreground = color(call.pop()); muted = color(call.pop());
  surface = color(call.pop()); primary = color(call.pop()); onPrimary = color(call.pop());
  versionLabel=call.pop();
  platformLabel=call.pop();
  const auto appId=call.pop(), displayName=call.pop(), executable=call.pop();
  frameLabel=call.pop();
  const auto minimize=call.pop(), close=call.pop();
  if (!backgroundBrush) {
    // Subclasses must remain executable until the installer window is destroyed.
    HMODULE module;
    GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
                      reinterpret_cast<LPCWSTR>(&Theme), &module);
    scale = MulDiv(static_cast<int>(GetDpiForWindow(parent)), 100, 96);
    MONITORINFO monitor{sizeof(monitor)};
    const bool hasMonitor = GetMonitorInfoW(MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST), &monitor);
    if (hasMonitor) {
      const int width = monitor.rcWork.right - monitor.rcWork.left, height = monitor.rcWork.bottom - monitor.rcWork.top;
      scale = std::min({scale, width * 100 / windowWidth, height * 100 / windowHeight});
    }
    ULONG_PTR token; Gdiplus::GdiplusStartupInput input; Gdiplus::GdiplusStartup(&token,&input,nullptr);
    const auto font = [](const wchar_t* family, int height, int weight) {
      return CreateFontW(-px(height),0,0,0,weight,FALSE,FALSE,FALSE,DEFAULT_CHARSET,0,0,CLEARTYPE_QUALITY,0,family);
    };
    bodyFont=font(L"Segoe UI",14,FW_NORMAL);
    titleFont=font(L"Segoe UI",24,FW_SEMIBOLD);
    headingFont=font(L"Segoe UI",31,FW_SEMIBOLD);
    emphasisFont=font(L"Segoe UI",14,FW_SEMIBOLD);
    captionFont=font(L"Segoe UI",12,FW_NORMAL);
    monoFont=font(L"Consolas",12,FW_NORMAL);
    darkMode = GetRValue(background) < 128;
    HIGHCONTRASTW contrast{sizeof(contrast)};
    highContrast = SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) &&
                   (contrast.dwFlags & HCF_HIGHCONTRASTON);
    BOOL animation = TRUE;
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animation, 0);
    animate = animation && !highContrast;
    if (highContrast) {
      background=surface=GetSysColor(COLOR_WINDOW); foreground=muted=GetSysColor(COLOR_WINDOWTEXT);
      primary=GetSysColor(COLOR_HIGHLIGHT); onPrimary=GetSysColor(COLOR_HIGHLIGHTTEXT);
    }
    frameColor = highContrast ? background : darkMode ? RGB(37,39,44) : RGB(247,247,248);
    borderColor = highContrast ? foreground : darkMode ? RGB(59,63,72) : RGB(223,226,231);
    backgroundBrush = CreateSolidBrush(background); surfaceBrush = CreateSolidBrush(surface);
    frameBrush = CreateSolidBrush(frameColor);
    installerWindow=parent;
    taskbarIdentity(parent,appId,displayName,executable);
    SetWindowSubclass(parent,windowProc,1,0);
    const LONG_PTR style=GetWindowLongPtrW(parent,GWL_STYLE);
    SetWindowLongPtrW(parent,GWL_STYLE,(style & ~(WS_CAPTION|WS_THICKFRAME|WS_MAXIMIZEBOX|DS_MODALFRAME))|WS_POPUP|WS_MINIMIZEBOX|WS_SYSMENU|WS_CLIPCHILDREN);
    SetWindowLongPtrW(parent,GWL_EXSTYLE,GetWindowLongPtrW(parent,GWL_EXSTYLE)&
                     ~(WS_EX_DLGMODALFRAME|WS_EX_CLIENTEDGE|WS_EX_STATICEDGE|WS_EX_WINDOWEDGE));
    const int left = (monitor.rcWork.left + monitor.rcWork.right - px(windowWidth)) / 2;
    const int top = (monitor.rcWork.top + monitor.rcWork.bottom - px(windowHeight)) / 2;
    SetWindowPos(parent, nullptr, left, top, px(windowWidth),px(windowHeight),
                 SWP_NOZORDER | SWP_FRAMECHANGED | (hasMonitor ? 0 : SWP_NOMOVE));
    const int corner=2; DwmSetWindowAttribute(parent,33,&corner,sizeof(corner));
    CreateWindowW(L"BUTTON",minimize.c_str(),WS_CHILD|WS_VISIBLE|BS_OWNERDRAW,px(674),0,px(44),px(43),parent,reinterpret_cast<HMENU>(IDFRAMEMINIMIZE),module,nullptr);
    CreateWindowW(L"BUTTON",close.c_str(),WS_CHILD|WS_VISIBLE|BS_OWNERDRAW,px(718),0,px(44),px(43),parent,reinterpret_cast<HMENU>(IDFRAMECLOSE),module,nullptr);
    BOOL dark = darkMode;
    DwmSetWindowAttribute(parent, 20, &dark, sizeof(dark));
  }
  SetWindowSubclass(parent, windowProc, 1, 0);
  EnumChildWindows(parent, styleChild, 0);
  EnumChildWindows(parent, hideChrome, reinterpret_cast<LPARAM>(parent));
  EnableWindow(GetDlgItem(parent,IDFRAMECLOSE),TRUE);
  layoutFooter(parent, true);
  InvalidateRect(parent, nullptr, FALSE);
}
extern "C" __declspec(dllexport) void __cdecl Page(HWND parent, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  HWND page = reinterpret_cast<HWND>(wcstoull(call.pop().c_str(), nullptr, 0));
  const auto scene=call.pop();
  SetPropW(page,L"VarinScene",reinterpret_cast<HANDLE>(1));
  if (scene == L"ready" || scene == L"upgrade") {
    SetPropW(page,L"VarinDestination",reinterpret_cast<HANDLE>(scene == L"upgrade" ? 195 : 163));
  } else RemovePropW(page,L"VarinDestination");
  positionPage(page);
  SetWindowSubclass(page, windowProc, 1, 0);
  EnumChildWindows(page, styleChild, 0);
  EnumChildWindows(parent, hideChrome, reinterpret_cast<LPARAM>(parent));
  EnableWindow(GetDlgItem(parent,IDFRAMECLOSE),TRUE);
  layoutFooter(parent, true);
  if (scene == L"complete") {
    SetPropW(page, L"VarinComplete", reinterpret_cast<HANDLE>(1));
    SetPropW(parent, L"VarinFinished", reinterpret_cast<HANDLE>(1));
    animateArt(page, 9);
  }
  InvalidateRect(page, nullptr, FALSE);
}
extern "C" __declspec(dllexport) void __cdecl OpenAfterFinish(HWND parent, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  call.push(GetPropW(parent, L"VarinSkipLaunch") ? L"0" : L"1");
}
extern "C" __declspec(dllexport) void __cdecl Place(HWND, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  HWND control=reinterpret_cast<HWND>(wcstoull(call.pop().c_str(),nullptr,0));
  const int x=_wtoi(call.pop().c_str()), y=_wtoi(call.pop().c_str());
  const int w=_wtoi(call.pop().c_str()), h=_wtoi(call.pop().c_str());
  move(control,x,y,w,h);
}
extern "C" __declspec(dllexport) void __cdecl Link(HWND, int size, wchar_t*, Stack** stack, void*) {
  Call call{size,stack}; HWND control=reinterpret_cast<HWND>(wcstoull(call.pop().c_str(),nullptr,0));
  const auto location=call.pop();
  if (location==L"footer") SetPropW(control,L"VarinFooter",reinterpret_cast<HANDLE>(1));
  if (location==L"card") SetPropW(control,L"VarinCard",reinterpret_cast<HANDLE>(1));
  SetPropW(control,L"VarinLink",reinterpret_cast<HANDLE>(1)); InvalidateRect(control,nullptr,FALSE);
}
extern "C" __declspec(dllexport) void __cdecl TextStyle(HWND, int size, wchar_t*, Stack** stack, void*) {
  Call call{size,stack}; HWND control=reinterpret_cast<HWND>(wcstoull(call.pop().c_str(),nullptr,0)); auto role=call.pop();
  if (role.size() > 5 && role.compare(role.size()-5,5,L"-card")==0) {
    SetPropW(control,L"VarinCard",reinterpret_cast<HANDLE>(1));
    role.resize(role.size()-5);
  } else RemovePropW(control,L"VarinCard");
  if(role.find(L"muted")!=std::wstring::npos) SetPropW(control,L"VarinMuted",reinterpret_cast<HANDLE>(1));
  else RemovePropW(control,L"VarinMuted");
  const auto style=GetWindowLongPtrW(control,GWL_STYLE);
  SetWindowLongPtrW(control,GWL_STYLE,(style & ~SS_TYPEMASK)|SS_LEFT);
  HFONT font=bodyFont;
  if (role==L"heading") font=headingFont;
  else if (role==L"title") font=titleFont;
  else if (role==L"label") font=emphasisFont;
  else if (role==L"muted-mono") font=monoFont;
  else if (role==L"muted-small") font=captionFont;
  SendMessageW(control,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);
}
static HWND makeControl(HWND page, const wchar_t* kind, const std::wstring& text, int id, DWORD style,
                        int x, int y, int w, int h, HFONT font) {
  HWND control = CreateWindowW(kind, text.c_str(), WS_CHILD | style, px(x), px(y), px(w), px(h),
                               page, reinterpret_cast<HMENU>(id), nullptr, nullptr);
  SendMessageW(control, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
  return control;
}
extern "C" __declspec(dllexport) void __cdecl Progress(HWND parent, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  HWND page = reinterpret_cast<HWND>(wcstoull(call.pop().c_str(), nullptr, 0));
  const auto title = call.pop(), details = call.pop(), hideDetails = call.pop(), logTitle = call.pop(), copy = call.pop();
  const std::wstring steps[]{call.pop(), call.pop(), call.pop(), call.pop()};
  auto* view = new ProgressView;
  view->showDetails = details;
  view->hideDetails = hideDetails;
  view->upgrade = call.pop() == L"1";
  view->entryChars = size;
  SetPropW(page, L"VarinProgressView", view);
  SetPropW(page, L"VarinScene", reinterpret_cast<HANDLE>(1));
  positionPage(page);
  SetWindowSubclass(page, windowProc, 1, 0);
  EnumChildWindows(page, styleChild, 0);
  EnumChildWindows(parent, hideChrome, reinterpret_cast<LPARAM>(parent));
  makeControl(page, L"STATIC", title, IDTITLE, WS_VISIBLE, 30, 67, 361, 46, titleFont);
  for (const auto& step : steps) {
    if (step.empty()) break;
    makeControl(page, L"STATIC", step, IDSTEP + static_cast<int>(view->count), WS_VISIBLE,
                56, 125 + static_cast<int>(view->count) * 27, 335, 22, bodyFont);
    ++view->count;
  }
  HWND status = makeControl(page,L"STATIC",steps[0],IDDESCRIPTION, WS_VISIBLE, 30, 250, 279, 24, captionFont);
  SetPropW(status,L"VarinMuted",reinterpret_cast<HANDLE>(1));
  makeControl(page,L"STATIC",L"0%",IDPERCENT,WS_VISIBLE|SS_OWNERDRAW,311,250,80,24,monoFont);
  // Keep the engine's log and progress controls available to NSIS offscreen.
  for (const int id : {1004, 1006, 1016, 1027}) move(GetDlgItem(page, id), windowWidth, 0, 0, 0);
  makeControl(page,L"STATIC",logTitle,IDLOGTITLE,0,443,43,202,24,emphasisFont);
  auto copyButton = makeControl(page,L"BUTTON",copy,IDCOPY,WS_TABSTOP|BS_OWNERDRAW,653,40,64,30,bodyFont);
  SetPropW(copyButton,L"VarinLink",reinterpret_cast<HANDLE>(1));
  styleChild(copyButton,0);
  makeControl(page,L"EDIT",L"",IDLOG,WS_TABSTOP|WS_VSCROLL|ES_MULTILINE|ES_READONLY,
              443,76,274,194,monoFont);
  auto detailButton = makeControl(page,L"BUTTON",details,IDDETAILS,WS_VISIBLE|WS_TABSTOP|BS_OWNERDRAW,23,350,132,34,bodyFont);
  SetPropW(detailButton,L"VarinLink",reinterpret_cast<HANDLE>(1));
  styleChild(detailButton,0);
  makeControl(page,L"EDIT",L"",IDERROR,WS_TABSTOP|WS_VSCROLL|ES_MULTILINE|ES_READONLY,
              30,128,361,150,bodyFont);
  HWND progress = makeControl(page,PROGRESS_CLASSW,L"",IDPROGRESS,WS_VISIBLE,30,282,361,7,bodyFont);
  SendMessageW(progress, PBM_SETRANGE32, 0, 100);
  SetWindowSubclass(progress,progressProc,1,0);
  ShowWindow(GetDlgItem(parent, IDBACK), SW_HIDE);
  ShowWindow(GetDlgItem(parent, IDOK), SW_HIDE);
  layoutFooter(parent, false);
  EnableWindow(GetDlgItem(parent,IDFRAMECLOSE),IsWindowEnabled(GetDlgItem(parent,IDCANCEL)));
  animateArt(page, -8);
}
extern "C" __declspec(dllexport) void __cdecl Stage(HWND, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  HWND page = reinterpret_cast<HWND>(wcstoull(call.pop().c_str(), nullptr, 0));
  const auto stage = static_cast<WPARAM>(_wtoi(call.pop().c_str()));
  SendMessageW(page, stepMessage, stage, 0);
}
static std::wstring windowText(HWND window) {
  std::wstring text(GetWindowTextLengthW(window)+1, L'\0');
  int length = GetWindowTextW(window, text.data(), static_cast<int>(text.size()));
  text.resize(length);
  return text;
}
extern "C" __declspec(dllexport) void __cdecl Retry(HWND parent, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  HWND page = reinterpret_cast<HWND>(wcstoull(call.pop().c_str(), nullptr, 0));
  const auto title=call.pop(), detail=call.pop(), retry=call.pop(), cancel=call.pop();
  if (!retrySignal.value) retrySignal.value=CreateEventW(nullptr,TRUE,FALSE,nullptr);
  if (!retrySignal.value) { call.push(L"cancel"); return; }
  ResetEvent(retrySignal.value);
  HWND next=GetDlgItem(parent, IDOK), close=GetDlgItem(parent, IDCANCEL), heading=GetDlgItem(page, IDTITLE);
  const auto oldNext=windowText(next), oldClose=windowText(close), oldHeading=windowText(heading);
  BOOL nextEnabled=IsWindowEnabled(next), closeEnabled=IsWindowEnabled(close);
  BOOL nextVisible=IsWindowVisible(next), closeVisible=IsWindowVisible(close);
  SendMessageW(page, errorMessage, 0, reinterpret_cast<LPARAM>(&detail));
  SetWindowTextW(heading,title.c_str()); SetWindowTextW(next,retry.c_str()); SetWindowTextW(close,cancel.c_str());
  EnableWindow(next,TRUE); EnableWindow(close,TRUE);
  layoutFooter(parent, true);
  ShowWindow(next,SW_SHOW); ShowWindow(close,SW_SHOW); EnableWindow(GetDlgItem(parent,IDFRAMECLOSE),TRUE);
  retryDecision=-1; awaitingRetry=true;
  SendMessageW(parent, WM_NEXTDLGCTL, reinterpret_cast<WPARAM>(next), TRUE);
  while(retryDecision<0) {
    // Install sections run on an NSIS worker thread. Button commands reach the
    // window thread, so wake the worker explicitly instead of waiting for its messages.
    const DWORD result=MsgWaitForMultipleObjects(1,&retrySignal.value,FALSE,INFINITE,QS_ALLINPUT);
    if(result==WAIT_OBJECT_0) break;
    if(result==WAIT_FAILED) { retryDecision=0; break; }
    MSG event;
    while(PeekMessageW(&event,nullptr,0,0,PM_REMOVE)) {
      if(event.message==WM_QUIT) { PostQuitMessage(static_cast<int>(event.wParam)); retryDecision=0; break; }
      if(!IsDialogMessageW(parent,&event)) { TranslateMessage(&event); DispatchMessageW(&event); }
    }
  }
  awaitingRetry=false;
  SendMessageW(page, errorMessage, 0, 0);
  SetWindowTextW(heading,oldHeading.c_str()); SetWindowTextW(next,oldNext.c_str()); SetWindowTextW(close,oldClose.c_str());
  EnableWindow(next,nextEnabled); EnableWindow(close,closeEnabled);
  ShowWindow(next,nextVisible?SW_SHOW:SW_HIDE);
  layoutFooter(parent, nextVisible);
  ShowWindow(close,closeVisible?SW_SHOW:SW_HIDE);
  EnableWindow(GetDlgItem(parent,IDFRAMECLOSE),closeEnabled);
  call.push(retryDecision==1?L"retry":L"cancel");
}
static std::wstring systemError(DWORD code) {
  wchar_t* text = nullptr;
  FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                 nullptr, code, 0, reinterpret_cast<LPWSTR>(&text), 0, nullptr);
  std::wstring result = text ? text : L"Windows operation failed";
  if (text) LocalFree(text);
  while (!result.empty() && (result.back() == L'\r' || result.back() == L'\n')) result.pop_back();
  return result + L" (Win32 " + std::to_wstring(code) + L")";
}
extern "C" __declspec(dllexport) void __cdecl Extract(HWND parent, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  const auto executable = call.pop(), archive = call.pop(), destination = call.pop();
  HWND page = reinterpret_cast<HWND>(wcstoull(call.pop().c_str(), nullptr, 0));
  SendMessageW(page, stepMessage, Extracting, 0);
  Handle reader, writer, input, job, process, thread;
  SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
  DWORD code = 0;
  if (!CreatePipe(&reader.value, &writer.value, &security, 0)) code = GetLastError();
  if (!code && !SetHandleInformation(reader.value, HANDLE_FLAG_INHERIT, 0)) code = GetLastError();
  if (!code) {
    input.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING, 0, nullptr);
    if (input.value == INVALID_HANDLE_VALUE) code = GetLastError();
  }
  if (!code) {
    job.value = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) code = GetLastError();
  }
  std::wstring command = L"\"" + executable + L"\" x \"" + archive + L"\" \"-o" + destination + L"\" -y -bso0 -bse2 -bsp1 -sccUTF-8";
  if (!code) {
    STARTUPINFOW startup{sizeof(startup)};
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdOutput = writer.value; startup.hStdError = writer.value;
    startup.hStdInput = input.value;
    PROCESS_INFORMATION info{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
                        CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, nullptr, &startup, &info)) code = GetLastError();
    else {
      process.value = info.hProcess; thread.value = info.hThread;
      if (!AssignProcessToJobObject(job.value, process.value)) { code = GetLastError(); TerminateProcess(process.value, code); }
      else if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) { code = GetLastError(); TerminateProcess(process.value, code); }
    }
  }
  if (writer.value) { CloseHandle(writer.value); writer.value = nullptr; }
  if (code) {
    if (process.value) WaitForSingleObject(process.value, INFINITE);
    call.push(systemError(code)); call.push(std::to_wstring(code)); return;
  }
  std::string line, lastError;
  int previous = 0;
  auto read = [&] {
    DWORD available = 0, count = 0;
    while (PeekNamedPipe(reader.value, nullptr, 0, nullptr, &available, nullptr) && available) {
      char buffer[4096];
      if (!ReadFile(reader.value, buffer, std::min<DWORD>(available, sizeof(buffer)), &count, nullptr)) break;
      for (DWORD i=0; i<count; ++i) {
        char c = buffer[i];
        if (c == '\r' || c == '\n' || c == '\b') {
          if (!line.empty() && line.find('%') == std::string::npos) {
            lastError += line + "\r\n";
            if (lastError.size() > static_cast<size_t>(size)) lastError.erase(0, lastError.size()-size);
          }
          line.clear();
        } else {
          line += c;
          // NSIS result strings have a fixed character capacity; keep the visible diagnostic tail.
          if (line.size() > static_cast<size_t>(size)) line.erase(0, line.size()-size);
          if (c == '%') {
            size_t start = line.size()-1;
            while (start && line[start-1] >= '0' && line[start-1] <= '9') --start;
            if (start < line.size()-1 && line.size()-start <= 4 && line.find_first_not_of(" \t") == start) {
              int percent = std::stoi(line.substr(start, line.size()-start-1));
              if (percent > previous && percent <= 100) {
                previous = percent;
                SendMessageW(page, progressMessage, Extracting, percent);
              }
            }
          }
        }
      }
    }
  };
  while (true) {
    read();
    DWORD wait = MsgWaitForMultipleObjects(1, &process.value, FALSE, 50, QS_ALLINPUT);
    if (wait == WAIT_OBJECT_0) { read(); break; }
    if (wait == WAIT_FAILED) { code = GetLastError(); TerminateJobObject(job.value, code); break; }
    MSG message;
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
      if (message.message == WM_QUIT) { TerminateJobObject(job.value, ERROR_CANCELLED); PostQuitMessage(static_cast<int>(message.wParam)); code = ERROR_CANCELLED; break; }
      if (!IsDialogMessageW(parent, &message)) { TranslateMessage(&message); DispatchMessageW(&message); }
    }
    if (code) break;
  }
  if (!code && !GetExitCodeProcess(process.value, &code)) code = GetLastError();
  if (code) WaitForSingleObject(process.value, INFINITE);
  const int length = MultiByteToWideChar(CP_UTF8, 0, lastError.data(), static_cast<int>(lastError.size()), nullptr, 0);
  std::wstring detail(length, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, lastError.data(), static_cast<int>(lastError.size()), detail.data(), length);
  call.push(detail); call.push(std::to_wstring(code));
}

struct RemovalProgress {
  HWND page = nullptr;
  uint64_t total = 0, completed = 0;
  int last = 0;

  void report(int percent) {
    if (page && percent > last) {
      last = percent;
      PostMessageW(page, progressMessage, Removing, percent);
    }
  }
  void advance() {
    if (total) report(static_cast<int>(std::min<uint64_t>(99, ++completed * 100 / total)));
  }
};
static void removeTree(const std::wstring& path, DWORD& failure, std::wstring& failedPath,
                       RemovalProgress* progress = nullptr) {
  const DWORD attributes = GetFileAttributesW(path.c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES) {
    DWORD error = GetLastError();
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return;
    if (!failure) { failure = error; failedPath = path; }
    return;
  }
  if ((attributes & FILE_ATTRIBUTE_DIRECTORY) && !(attributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    WIN32_FIND_DATAW item{};
    HANDLE search = FindFirstFileW((path + L"\\*").c_str(), &item);
    if (search != INVALID_HANDLE_VALUE) {
      do {
        if (wcscmp(item.cFileName, L".") && wcscmp(item.cFileName, L".."))
          removeTree(path + L"\\" + item.cFileName, failure, failedPath, progress);
      } while (FindNextFileW(search, &item));
      DWORD error = GetLastError();
      FindClose(search);
      if (error != ERROR_NO_MORE_FILES && !failure) { failure = error; failedPath = path; }
    } else if (GetLastError() != ERROR_FILE_NOT_FOUND && !failure) {
      failure = GetLastError(); failedPath = path;
    }
  }
  // Junctions and symlinks are removed as links; external targets are never traversed.
  if ((attributes & FILE_ATTRIBUTE_READONLY) && !(attributes & FILE_ATTRIBUTE_REPARSE_POINT))
    SetFileAttributesW(path.c_str(), attributes & ~FILE_ATTRIBUTE_READONLY);
  const BOOL removed = attributes & FILE_ATTRIBUTE_DIRECTORY ? RemoveDirectoryW(path.c_str()) : DeleteFileW(path.c_str());
  if (!removed && !failure) { failure = GetLastError(); failedPath = path; }
  if (removed && progress) progress->advance();
}
extern "C" __declspec(dllexport) void __cdecl RemoveData(HWND, int size, wchar_t*, Stack** stack, void*) {
  Call call{size, stack};
  std::wstring path = call.pop();
  if (path.rfind(L"\\\\?\\", 0) != 0) path = path.rfind(L"\\\\", 0) == 0 ? L"\\\\?\\UNC\\" + path.substr(2) : L"\\\\?\\" + path;
  DWORD failure = 0;
  std::wstring failedPath;
  removeTree(path, failure, failedPath);
  call.push(failure ? failedPath + L": " + systemError(failure) : L"");
  call.push(std::to_wstring(failure));
}

#include "installation-files.h"
