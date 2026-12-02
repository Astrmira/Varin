// The same two polygons used by the application icon, drawn in logical pixels.
namespace installer_art {
constexpr int canvasX = 428, canvasY = 28, canvasWidth = 302, canvasHeight = 260;

inline Gdiplus::Color rgb(COLORREF value, BYTE opacity = 255) {
  return {opacity, GetRValue(value), GetGValue(value), GetBValue(value)};
}

inline void shape(Gdiplus::GraphicsPath& path, float x, float y, float width, float height, float radius) {
  const float diameter = radius * 2;
  path.AddArc(x, y, diameter, diameter, 180, 90);
  path.AddArc(x + width - diameter, y, diameter, diameter, 270, 90);
  path.AddArc(x + width - diameter, y + height - diameter, diameter, diameter, 0, 90);
  path.AddArc(x, y + height - diameter, diameter, diameter, 90, 90);
  path.CloseFigure();
}

inline void layer(Gdiplus::Graphics& graphics, float x, float y, float width, float height, float radius,
                  Gdiplus::Color fill, Gdiplus::Color edge) {
  Gdiplus::GraphicsPath path;
  shape(path, x, y, width, height, radius);
  Gdiplus::SolidBrush brush(fill);
  Gdiplus::Pen pen(edge, 1.f);
  graphics.FillPath(&brush, &path);
  graphics.DrawPath(&pen, &path);
}

inline void mark(Gdiplus::Graphics& graphics, float x, float y, float size,
                 Gdiplus::Color upper, Gdiplus::Color lower) {
  const auto saved = graphics.Save();
  graphics.TranslateTransform(x, y);
  graphics.ScaleTransform(size / 128.f, size / 128.f);
  Gdiplus::SolidBrush first(upper), second(lower);
  graphics.FillPolygon(&first, brand0, static_cast<INT>(std::size(brand0)));
  graphics.FillPolygon(&second, brand1, static_cast<INT>(std::size(brand1)));
  graphics.Restore(saved);
}

inline void paint(HDC dc, float scale, bool dark, float offset, bool contrast) {
  using namespace Gdiplus;
  Graphics graphics(dc);
  graphics.ScaleTransform(scale, scale);
  graphics.TranslateTransform(static_cast<float>(canvasX), static_cast<float>(canvasY));
  graphics.SetSmoothingMode(SmoothingModeAntiAlias);
  GraphicsPath frame;
  shape(frame, .5f, .5f, canvasWidth - 1.f, canvasHeight - 1.f, 9.f);
  const Color base = contrast ? rgb(GetSysColor(COLOR_WINDOW)) : dark ? Color(42,44,48) : Color(230,235,243);
  const Color edge = contrast ? rgb(GetSysColor(COLOR_WINDOWTEXT)) : dark ? Color(59,63,72) : Color(210,219,231);
  SolidBrush background(base);
  graphics.FillPath(&background, &frame);
  const auto clipped = graphics.Save();
  graphics.SetClip(&frame);
  if (!contrast) {
    Pen grid(dark ? Color(19,192,196,202) : Color(43,135,154,178), 1.f);
    for (int x = 1; x < canvasWidth; x += 20) graphics.DrawLine(&grid, x, 0, x, canvasHeight);
    for (int y = 10; y < canvasHeight; y += 20) graphics.DrawLine(&grid, 0, y, canvasWidth, y);
    Pen guide(dark ? Color(77,177,181,189) : Color(100,118,139,166), 1.f);
    for (const Point point : {Point(24,24), Point(canvasWidth - 24,canvasHeight - 24)}) {
      graphics.DrawLine(&guide, point.X - 5, point.Y, point.X + 5, point.Y);
      graphics.DrawLine(&guide, point.X, point.Y - 5, point.X, point.Y + 5);
    }
    const auto guideTransform = graphics.Save();
    graphics.TranslateTransform(canvasWidth / 2.f + 13, canvasHeight / 2.f + 19);
    graphics.RotateTransform(13.f);
    guide.SetDashStyle(DashStyleDash);
    GraphicsPath trace;
    shape(trace, -71, -71, 142, 142, 30);
    graphics.DrawPath(&guide, &trace);
    graphics.Restore(guideTransform);
  }
  graphics.TranslateTransform(canvasWidth / 2.f + 5, canvasHeight / 2.f + 11);
  graphics.RotateTransform(-12.f);
  if (!contrast) {
    for (int spread = 12; spread >= 2; spread -= 2)
      layer(graphics, -71.f - spread, -65.f, 142.f + spread * 2.f, 143.f + spread,
            30.f + spread, Color(9, 13, 24, 40), Color(0, 0, 0, 0));
  }
  layer(graphics, -71, -71, 142, 142, 29,
        contrast ? base : dark ? Color(96,123,159) : Color(154,174,203), edge);
  graphics.TranslateTransform(-8.f, -14.f + offset);
  layer(graphics, -71, -71, 142, 142, 29, contrast ? base : Color(239,239,232),
        contrast ? edge : Color(251,251,246));
  layer(graphics, -64, -64, 128, 128, 23, contrast ? base : Color(239,239,232),
        contrast ? edge : Color(219,219,211));
  mark(graphics, 0, 0, 91, contrast ? edge : Color(32,39,42), contrast ? edge : Color(119,131,127));
  graphics.Restore(clipped);
  Pen border(edge, 1.f);
  graphics.DrawPath(&border, &frame);
}
}
