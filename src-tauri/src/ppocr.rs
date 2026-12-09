//! PP-OCRv6: обработка до и после нейросетей. Поиск строк (DB), вырезка строки по её
//! четырёхугольнику, подготовка строк для распознавателя и разбор его ответа (CTC).
//! Сами нейросети запускает `ppocr_engine.rs`. Здесь — только арифметика, её легко проверить тестами.
//!
//! Алгоритмы повторяют RapidOCR/PaddleOCR (DBPostProcess, get_rotate_crop_image, CTCLabelDecode),
//! чтобы результат совпадал с замерами на стенде.

/// Точка на изображении (x, y) в пикселях.
pub type Pt = [f32; 2];
/// Четырёхугольник строки: левый верхний, правый верхний, правый нижний, левый нижний углы.
pub type Quad = [Pt; 4];

/// Серое изображение: 1 байт на пиксель, строки без выравнивания.
#[derive(Clone)]
pub struct Gray {
    pub data: Vec<u8>,
    pub width: usize,
    pub height: usize,
}

impl Gray {
    pub fn new(data: Vec<u8>, width: usize, height: usize) -> Self {
        assert_eq!(data.len(), width * height);
        Self { data, width, height }
    }

    /// Значение в точке с билинейной интерполяцией; за краем — ближайший край (BORDER_REPLICATE).
    fn sample(&self, x: f32, y: f32) -> f32 {
        let (w, h) = (self.width as isize, self.height as isize);
        let x0 = x.floor();
        let y0 = y.floor();
        let (fx, fy) = (x - x0, y - y0);
        let px = |xi: isize, yi: isize| -> f32 {
            let xi = xi.clamp(0, w - 1) as usize;
            let yi = yi.clamp(0, h - 1) as usize;
            self.data[yi * self.width + xi] as f32
        };
        let (xi, yi) = (x0 as isize, y0 as isize);
        let top = px(xi, yi) * (1.0 - fx) + px(xi + 1, yi) * fx;
        let bottom = px(xi, yi + 1) * (1.0 - fx) + px(xi + 1, yi + 1) * fx;
        top * (1.0 - fy) + bottom * fy
    }

    /// Масштаб с билинейной интерполяцией, как cv2.resize(INTER_LINEAR): центры пикселей на +0,5.
    pub fn resize(&self, dw: usize, dh: usize) -> Vec<f32> {
        let (sx, sy) = (self.width as f32 / dw as f32, self.height as f32 / dh as f32);
        let mut out = Vec::with_capacity(dw * dh);
        for y in 0..dh {
            let fy = ((y as f32 + 0.5) * sy - 0.5).max(0.0);
            for x in 0..dw {
                let fx = ((x as f32 + 0.5) * sx - 0.5).max(0.0);
                out.push(self.sample(fx, fy));
            }
        }
        out
    }
}

// ---------------------------------------------------------------- детектор строк

/// Длинная сторона входа детектора (как Global.max_side_len в RapidOCR).
pub const DET_MAX_SIDE: usize = 4000;
const DET_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const DET_STD: [f32; 3] = [0.229, 0.224, 0.225];

/// Параметры поиска строк из inference.yml детектора PP-OCRv6.
pub struct DbParams {
    pub thresh: f32,
    pub box_thresh: f32,
    pub unclip_ratio: f32,
    pub max_candidates: usize,
    pub min_size: f32,
}

pub const DB: DbParams = DbParams { thresh: 0.2, box_thresh: 0.45, unclip_ratio: 1.4, max_candidates: 3000, min_size: 3.0 };

/// Размер входа детектора: стороны кратны 32, длинная не больше DET_MAX_SIDE, короткая не меньше 64.
pub fn det_size(w: usize, h: usize) -> (usize, usize) {
    let mut k = 1.0f64;
    let max = w.max(h) as f64;
    if max > DET_MAX_SIDE as f64 {
        k = DET_MAX_SIDE as f64 / max;
    }
    let min = w.min(h) as f64 * k;
    if min < 64.0 {
        k *= 64.0 / min;
    }
    let r = |v: usize| (((v as f64 * k) / 32.0).round() as usize * 32).max(32);
    (r(w), r(h))
}

/// Вход детектора [1, 3, H, W]: серое изображение в трёх одинаковых каналах, нормировка ImageNet.
pub fn det_input(img: &Gray) -> (Vec<f32>, usize, usize) {
    let (dw, dh) = det_size(img.width, img.height);
    let plane = img.resize(dw, dh);
    let mut out = Vec::with_capacity(3 * dw * dh);
    for c in 0..3 {
        out.extend(plane.iter().map(|&v| (v / 255.0 - DET_MEAN[c]) / DET_STD[c]));
    }
    (out, dw, dh)
}

/// Карта вероятностей детектора (pw × ph) → четырёхугольники строк в координатах исходного изображения,
/// по порядку чтения (сверху вниз, слева направо).
pub fn db_boxes(pred: &[f32], pw: usize, ph: usize, src_w: usize, src_h: usize, p: &DbParams) -> Vec<Quad> {
    let bitmap = dilate(&pred.iter().map(|&v| v > p.thresh).collect::<Vec<_>>(), pw, ph);
    let mut boxes = Vec::new();
    for comp in components(&bitmap, pw, ph).into_iter().take(p.max_candidates) {
        let Some((quad, sside)) = mini_box(&comp) else { continue };
        if sside < p.min_size || box_score(pred, pw, ph, &quad) < p.box_thresh {
            continue;
        }
        let (quad, sside) = unclip(&quad, p.unclip_ratio);
        if sside < p.min_size + 2.0 {
            continue;
        }
        let scale = |q: Pt| {
            [
                (q[0] / pw as f32 * src_w as f32).round().clamp(0.0, src_w as f32),
                (q[1] / ph as f32 * src_h as f32).round().clamp(0.0, src_h as f32),
            ]
        };
        let q = order_points(&quad.map(scale)).map(|q| [q[0].clamp(0.0, src_w as f32 - 1.0), q[1].clamp(0.0, src_h as f32 - 1.0)]);
        let width = dist(q[0], q[1]) as i32;
        let height = dist(q[0], q[3]) as i32;
        if width <= 3 || height <= 3 {
            continue;
        }
        boxes.push(q);
    }
    sort_boxes(&mut boxes);
    boxes
}

/// cv2.dilate с ядром 2×2: точка закрашена, если закрашена она или соседи слева, сверху, слева сверху.
fn dilate(src: &[bool], w: usize, h: usize) -> Vec<bool> {
    let mut out = vec![false; w * h];
    for y in 0..h {
        for x in 0..w {
            let at = |dx: usize, dy: usize| x >= dx && y >= dy && src[(y - dy) * w + (x - dx)];
            out[y * w + x] = at(0, 0) || at(1, 0) || at(0, 1) || at(1, 1);
        }
    }
    out
}

/// Связные области (8 соседей). Для каждой — крайние левая и правая точки каждой её строки:
/// их выпуклой оболочки достаточно, чтобы найти описанный прямоугольник.
fn components(bitmap: &[bool], w: usize, h: usize) -> Vec<Vec<Pt>> {
    let mut label = vec![u32::MAX; w * h];
    let mut out = Vec::new();
    let mut stack = Vec::new();
    for start in 0..w * h {
        if !bitmap[start] || label[start] != u32::MAX {
            continue;
        }
        let id = out.len() as u32;
        // По строкам: (min x, max x).
        let mut rows: std::collections::BTreeMap<usize, (usize, usize)> = Default::default();
        label[start] = id;
        stack.push(start);
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            let r = rows.entry(y).or_insert((x, x));
            r.0 = r.0.min(x);
            r.1 = r.1.max(x);
            for dy in -1isize..=1 {
                for dx in -1isize..=1 {
                    let (nx, ny) = (x as isize + dx, y as isize + dy);
                    if nx < 0 || ny < 0 || nx >= w as isize || ny >= h as isize {
                        continue;
                    }
                    let j = ny as usize * w + nx as usize;
                    if bitmap[j] && label[j] == u32::MAX {
                        label[j] = id;
                        stack.push(j);
                    }
                }
            }
        }
        let mut pts = Vec::with_capacity(rows.len() * 2);
        for (y, (x0, x1)) in rows {
            pts.push([x0 as f32, y as f32]);
            if x1 != x0 {
                pts.push([x1 as f32, y as f32]);
            }
        }
        out.push(pts);
    }
    out
}

fn dist(a: Pt, b: Pt) -> f32 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt()
}

fn cross(o: Pt, a: Pt, b: Pt) -> f32 {
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
}

/// Выпуклая оболочка (монотонная цепь), против часовой стрелки в координатах с осью y вниз — неважно.
fn hull(points: &[Pt]) -> Vec<Pt> {
    let mut p = points.to_vec();
    p.sort_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
    p.dedup();
    if p.len() < 3 {
        return p;
    }
    let mut h: Vec<Pt> = Vec::with_capacity(p.len() * 2);
    for pass in 0..2 {
        let start = h.len();
        let iter: Box<dyn Iterator<Item = &Pt>> = if pass == 0 { Box::new(p.iter()) } else { Box::new(p.iter().rev()) };
        for &q in iter {
            while h.len() >= start + 2 && cross(h[h.len() - 2], h[h.len() - 1], q) <= 0.0 {
                h.pop();
            }
            h.push(q);
        }
        h.pop();
    }
    h
}

/// Прямоугольник наименьшей площади вокруг точек (cv2.minAreaRect) → углы и ширина, высота.
fn min_area_rect(points: &[Pt]) -> Option<([Pt; 4], f32, f32)> {
    let h = hull(points);
    if h.len() < 3 {
        return None;
    }
    let mut best: Option<(f32, [Pt; 4], f32, f32)> = None;
    for i in 0..h.len() {
        let (a, b) = (h[i], h[(i + 1) % h.len()]);
        let len = dist(a, b);
        if len == 0.0 {
            continue;
        }
        let u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
        let v = [-u[1], u[0]];
        let (mut u0, mut u1, mut v0, mut v1) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
        for q in &h {
            let pu = q[0] * u[0] + q[1] * u[1];
            let pv = q[0] * v[0] + q[1] * v[1];
            u0 = u0.min(pu);
            u1 = u1.max(pu);
            v0 = v0.min(pv);
            v1 = v1.max(pv);
        }
        let area = (u1 - u0) * (v1 - v0);
        if best.as_ref().is_none_or(|b| area < b.0) {
            let corner = |a: f32, b: f32| [u[0] * a + v[0] * b, u[1] * a + v[1] * b];
            best = Some((area, [corner(u0, v0), corner(u1, v0), corner(u1, v1), corner(u0, v1)], u1 - u0, v1 - v0));
        }
    }
    best.map(|(_, c, w, h)| (c, w, h))
}

/// Углы по порядку: левый верхний, правый верхний, правый нижний, левый нижний (get_mini_boxes).
fn order_points(c: &[Pt; 4]) -> Quad {
    let mut p = *c;
    p.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let (tl, bl) = if p[0][1] <= p[1][1] { (p[0], p[1]) } else { (p[1], p[0]) };
    let (tr, br) = if p[2][1] <= p[3][1] { (p[2], p[3]) } else { (p[3], p[2]) };
    [tl, tr, br, bl]
}

fn mini_box(points: &[Pt]) -> Option<(Quad, f32)> {
    let (corners, w, h) = min_area_rect(points)?;
    Some((order_points(&corners), w.min(h)))
}

/// Средняя вероятность внутри четырёхугольника (box_score_fast).
fn box_score(pred: &[f32], w: usize, h: usize, q: &Quad) -> f32 {
    let xs = q.map(|p| p[0]);
    let ys = q.map(|p| p[1]);
    let clampx = |v: f32| (v as isize).clamp(0, w as isize - 1) as usize;
    let clampy = |v: f32| (v as isize).clamp(0, h as isize - 1) as usize;
    let (x0, x1) = (clampx(xs.iter().cloned().fold(f32::MAX, f32::min).floor()), clampx(xs.iter().cloned().fold(f32::MIN, f32::max).ceil()));
    let (y0, y1) = (clampy(ys.iter().cloned().fold(f32::MAX, f32::min).floor()), clampy(ys.iter().cloned().fold(f32::MIN, f32::max).ceil()));
    // Как fillPoly по целым координатам углов.
    let qi = q.map(|p| [p[0].trunc(), p[1].trunc()]);
    let sign = cross(qi[0], qi[1], qi[2]).signum();
    let inside = |x: f32, y: f32| (0..4).all(|i| cross(qi[i], qi[(i + 1) % 4], [x, y]) * sign >= -1e-3);
    let (mut sum, mut n) = (0.0f64, 0usize);
    for y in y0..=y1 {
        for x in x0..=x1 {
            if inside(x as f32, y as f32) {
                sum += pred[y * w + x] as f64;
                n += 1;
            }
        }
    }
    if n == 0 { 0.0 } else { (sum / n as f64) as f32 }
}

/// Расширить прямоугольник на area·ratio/perimeter с каждой стороны (unclip с круглыми углами
/// даёт после minAreaRect ровно такой прямоугольник).
fn unclip(q: &Quad, ratio: f32) -> (Quad, f32) {
    let w = dist(q[0], q[1]);
    let h = dist(q[0], q[3]);
    let d = if w + h > 0.0 { w * h * ratio / (2.0 * (w + h)) } else { 0.0 };
    let unit = |a: Pt, b: Pt| {
        let l = dist(a, b).max(1e-6);
        [(b[0] - a[0]) / l, (b[1] - a[1]) / l]
    };
    let (u, v) = (unit(q[0], q[1]), unit(q[0], q[3]));
    let shift = |p: Pt, su: f32, sv: f32| [p[0] + u[0] * su * d + v[0] * sv * d, p[1] + u[1] * su * d + v[1] * sv * d];
    let grown = [shift(q[0], -1.0, -1.0), shift(q[1], 1.0, -1.0), shift(q[2], 1.0, 1.0), shift(q[3], -1.0, 1.0)];
    (order_points(&grown), (w + 2.0 * d).min(h + 2.0 * d))
}

/// Сверху вниз; строки на одной высоте (разница меньше 10 точек) — слева направо (sorted_boxes).
fn sort_boxes(boxes: &mut [Quad]) {
    boxes.sort_by(|a, b| a[0][1].total_cmp(&b[0][1]).then(a[0][0].total_cmp(&b[0][0])));
    for i in 0..boxes.len().saturating_sub(1) {
        for j in (0..=i).rev() {
            if (boxes[j + 1][0][1] - boxes[j][0][1]).abs() < 10.0 && boxes[j + 1][0][0] < boxes[j][0][0] {
                boxes.swap(j, j + 1);
            } else {
                break;
            }
        }
    }
}

// ---------------------------------------------------------------- вырезка строки

/// Выпрямленная строка по её четырёхугольнику (get_rotate_crop_image).
/// Высокие узкие строки поворачиваются на 90° против часовой стрелки. Второе значение — был ли поворот.
pub fn crop_line(img: &Gray, q: &Quad) -> (Gray, bool) {
    let w = dist(q[0], q[1]).max(dist(q[2], q[3])) as usize;
    let h = dist(q[0], q[3]).max(dist(q[1], q[2])) as usize;
    let (w, h) = (w.max(1), h.max(1));
    let hm = homography(&[[0.0, 0.0], [w as f32, 0.0], [w as f32, h as f32], [0.0, h as f32]], q);
    let mut data = Vec::with_capacity(w * h);
    for y in 0..h {
        for x in 0..w {
            let (x, y) = (x as f64, y as f64);
            let z = hm[6] * x + hm[7] * y + 1.0;
            let sx = (hm[0] * x + hm[1] * y + hm[2]) / z;
            let sy = (hm[3] * x + hm[4] * y + hm[5]) / z;
            data.push(img.sample(sx as f32, sy as f32).round().clamp(0.0, 255.0) as u8);
        }
    }
    let out = Gray::new(data, w, h);
    if h as f32 / w as f32 >= 1.5 {
        (rot90(&out), true)
    } else {
        (out, false)
    }
}

/// np.rot90: поворот на 90° против часовой стрелки.
fn rot90(img: &Gray) -> Gray {
    let (w, h) = (img.width, img.height);
    let mut data = vec![0u8; w * h];
    for y in 0..w {
        for x in 0..h {
            data[y * h + x] = img.data[x * w + (w - 1 - y)];
        }
    }
    Gray::new(data, h, w)
}

/// Проективное преобразование, переводящее четыре точки `from` в `to` (8 коэффициентов, h33 = 1).
fn homography(from: &[Pt; 4], to: &[Pt; 4]) -> [f64; 8] {
    let mut a = [[0f64; 9]; 8];
    for i in 0..4 {
        let (x, y) = (from[i][0] as f64, from[i][1] as f64);
        let (u, v) = (to[i][0] as f64, to[i][1] as f64);
        a[2 * i] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, u];
        a[2 * i + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, v];
    }
    // Гаусс с выбором главного элемента.
    for col in 0..8 {
        let pivot = (col..8).max_by(|&i, &j| a[i][col].abs().total_cmp(&a[j][col].abs())).unwrap();
        a.swap(col, pivot);
        let p = a[col][col];
        if p.abs() < 1e-12 {
            return [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0];
        }
        for k in col..9 {
            a[col][k] /= p;
        }
        for row in 0..8 {
            if row != col {
                let f = a[row][col];
                for k in col..9 {
                    a[row][k] -= f * a[col][k];
                }
            }
        }
    }
    std::array::from_fn(|i| a[i][8])
}

// ---------------------------------------------------------------- распознаватель строк

pub const REC_HEIGHT: usize = 48;
/// Сколько строк распознавать за один запуск (rec_batch_num в RapidOCR).
pub const REC_BATCH: usize = 6;

/// Ширина входа распознавателя для пачки строк с наибольшим отношением ширины к высоте `max_ratio`.
/// Как в примере Metrika Labs: не меньше 640 точек и в полтора раза шире самой длинной строки.
pub fn rec_width(max_ratio: f32) -> usize {
    (REC_HEIGHT as f32 * (640.0 / REC_HEIGHT as f32).max(1.5 * max_ratio.max(1.0))) as usize
}

/// Вход распознавателя [N, 3, 48, W] и для каждой строки — ширина её изображения внутри W.
pub fn rec_input(lines: &[&Gray]) -> (Vec<f32>, usize, Vec<usize>) {
    let max_ratio = lines.iter().map(|l| l.width as f32 / l.height as f32).fold(1.0, f32::max);
    let w = rec_width(max_ratio);
    let plane = REC_HEIGHT * w;
    let mut out = vec![0f32; lines.len() * 3 * plane];
    let mut widths = Vec::with_capacity(lines.len());
    for (n, line) in lines.iter().enumerate() {
        let ratio = line.width as f32 / line.height as f32;
        let rw = ((REC_HEIGHT as f32 * ratio).ceil() as usize).clamp(1, w);
        let resized = line.resize(rw, REC_HEIGHT);
        for c in 0..3 {
            let base = (n * 3 + c) * plane;
            for y in 0..REC_HEIGHT {
                for x in 0..rw {
                    out[base + y * w + x] = (resized[y * rw + x] / 255.0 - 0.5) / 0.5;
                }
            }
        }
        widths.push(rw);
    }
    (out, w, widths)
}

/// Распознанная строка: текст, средняя уверенность и для каждой буквы — её столбцы на выходе сети.
pub struct RecText {
    pub text: Vec<char>,
    pub cols: Vec<(usize, usize)>,
    pub score: f32,
}

/// Жадный разбор CTC: самый вероятный символ в каждом столбце, без повторов и пустого символа (0).
/// `chars[i]` — символ класса i (chars[0] — пустой).
pub fn ctc_decode(probs: &[f32], steps: usize, classes: usize, chars: &[char]) -> RecText {
    let mut text = Vec::new();
    let mut cols: Vec<(usize, usize)> = Vec::new();
    let mut conf = Vec::new();
    let mut prev = 0usize;
    for t in 0..steps {
        let row = &probs[t * classes..(t + 1) * classes];
        let (idx, p) = row.iter().enumerate().fold((0, f32::MIN), |b, (i, &v)| if v > b.1 { (i, v) } else { b });
        if idx != 0 && idx == prev {
            if let Some(c) = cols.last_mut() {
                c.1 = t;
            }
        } else if idx != 0 {
            text.push(chars.get(idx).copied().unwrap_or('\u{FFFD}'));
            cols.push((t, t));
            conf.push(p);
        }
        prev = idx;
    }
    let score = if conf.is_empty() { 0.0 } else { conf.iter().sum::<f32>() / conf.len() as f32 };
    RecText { text, cols, score }
}

/// Насколько столбцы CTC запаздывают относительно букв, в шагах букв.
const CTC_LAG: f32 = 0.45;

/// Слова строки с прямоугольниками на странице: границы слов — по столбцам CTC, переведённым
/// в координаты строки и дальше через её четырёхугольник. `tensor_w` — ширина входа, `line_w` —
/// ширина изображения строки внутри него, `crop_w` — ширина вырезанной строки.
///
/// Сеть выдаёт букву ближе к её правому краю, поэтому столбцы сдвинуты вправо почти на полбуквы
/// (на сканах служебок — на 0,41–0,47 шага букв): рамки сдвигаются обратно на `CTC_LAG` шага.
pub fn words(rec: &RecText, steps: usize, tensor_w: usize, line_w: usize, crop_w: usize, q: &Quad, rotated: bool) -> Vec<(String, [f32; 4])> {
    let bbox = |pts: &[Pt]| {
        let xs = pts.iter().map(|p| p[0]);
        let ys = pts.iter().map(|p| p[1]);
        let (x0, x1) = (xs.clone().fold(f32::MAX, f32::min), xs.fold(f32::MIN, f32::max));
        let (y0, y1) = (ys.clone().fold(f32::MAX, f32::min), ys.fold(f32::MIN, f32::max));
        [x0, y0, x1 - x0, y1 - y0]
    };
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    // Шаг букв строки в столбцах сети.
    let pitch = match (rec.cols.first(), rec.cols.last()) {
        (Some(a), Some(z)) => (z.1 + 1 - a.0) as f32 / rec.text.len() as f32,
        _ => 0.0,
    };
    let col_x = |t: usize| -> f32 {
        let x = (t as f32 - CTC_LAG * pitch).max(0.0) * tensor_w as f32 / steps as f32;
        (x * crop_w as f32 / line_w as f32).clamp(0.0, crop_w as f32) / crop_w.max(1) as f32
    };
    let on_quad = |f0: f32, f1: f32| -> [f32; 4] {
        let lerp = |a: Pt, b: Pt, f: f32| [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
        bbox(&[lerp(q[0], q[1], f0), lerp(q[0], q[1], f1), lerp(q[3], q[2], f0), lerp(q[3], q[2], f1)])
    };
    let flush = |from: usize, to: usize, out: &mut Vec<(String, [f32; 4])>| {
        let text: String = rec.text[from..=to].iter().collect();
        let rect = if rotated { bbox(q) } else { on_quad(col_x(rec.cols[from].0), col_x(rec.cols[to].1 + 1)) };
        out.push((text, rect));
    };
    for i in 0..rec.text.len() {
        if rec.text[i].is_whitespace() {
            if let Some(s) = start.take() {
                flush(s, i - 1, &mut out);
            }
        } else if start.is_none() {
            start = Some(i);
        }
    }
    if let Some(s) = start {
        flush(s, rec.text.len() - 1, &mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-3
    }

    #[test]
    fn det_size_rounds_to_32_and_limits_long_side() {
        assert_eq!(det_size(1240, 1754), (1248, 1760));
        assert_eq!(det_size(8000, 4000), (4000, 2016));
        assert_eq!(det_size(40, 20), (128, 64));
    }

    #[test]
    fn min_area_rect_of_axis_aligned_block() {
        let pts: Vec<Pt> = (0..5).flat_map(|y| [[10.0, y as f32 + 20.0], [40.0, y as f32 + 20.0]]).collect();
        let (q, sside) = mini_box(&pts).unwrap();
        assert!(close(sside, 4.0));
        assert_eq!(q.map(|p| [p[0].round(), p[1].round()]), [[10.0, 20.0], [40.0, 20.0], [40.0, 24.0], [10.0, 24.0]]);
    }

    #[test]
    fn min_area_rect_follows_tilted_line() {
        // Наклонная полоса 100×10 под углом ~5,7°: прямоугольник по наклону уже, чем по осям.
        let mut pts = Vec::new();
        for x in 0..100 {
            for t in 0..10 {
                pts.push([x as f32, x as f32 * 0.1 + t as f32]);
            }
        }
        let (_, w, h) = min_area_rect(&pts).unwrap();
        assert!(w.min(h) < 10.0, "толщина {}", w.min(h));
        assert!(w.max(h) > 99.0);
    }

    #[test]
    fn finds_one_box_per_text_block() {
        let (w, h) = (200, 100);
        let mut pred = vec![0f32; w * h];
        for (x0, x1, y0, y1) in [(20, 120, 10, 22), (30, 180, 50, 64)] {
            for y in y0..y1 {
                for x in x0..x1 {
                    pred[y * w + x] = 0.9;
                }
            }
        }
        let boxes = db_boxes(&pred, w, h, w * 2, h * 2, &DB);
        assert_eq!(boxes.len(), 2);
        // Блок 100×12 → в два раза больше и расширен на d = 100·12·1,4/224 ≈ 7,5 с каждой стороны.
        let b = boxes[0];
        assert!(b[0][0] < 40.0 && b[0][0] > 15.0, "{b:?}");
        assert!(b[1][0] > 240.0 && b[1][0] < 265.0, "{b:?}");
        assert!(boxes[0][0][1] < boxes[1][0][1]);
    }

    #[test]
    fn weak_regions_are_dropped() {
        let (w, h) = (100, 50);
        let mut pred = vec![0f32; w * h];
        for y in 10..20 {
            for x in 10..60 {
                pred[y * w + x] = 0.3; // выше порога 0,2, но средняя ниже box_thresh 0,45
            }
        }
        assert!(db_boxes(&pred, w, h, w, h, &DB).is_empty());
    }

    #[test]
    fn boxes_on_one_row_go_left_to_right() {
        let mut b = [[[100.0, 52.0], [150.0, 52.0], [150.0, 60.0], [100.0, 60.0]], [[10.0, 50.0], [60.0, 50.0], [60.0, 58.0], [10.0, 58.0]], [[10.0, 5.0], [60.0, 5.0], [60.0, 12.0], [10.0, 12.0]]];
        sort_boxes(&mut b);
        assert_eq!(b.map(|q| q[0][0]), [10.0, 10.0, 100.0]);
        assert_eq!(b.map(|q| q[0][1]), [5.0, 50.0, 52.0]);
    }

    #[test]
    fn crop_of_axis_aligned_quad_copies_pixels() {
        let img = Gray::new((0..100u32).map(|v| v as u8).collect(), 10, 10);
        let (c, rotated) = crop_line(&img, &[[2.0, 3.0], [7.0, 3.0], [7.0, 5.0], [2.0, 5.0]]);
        assert!(!rotated);
        assert_eq!((c.width, c.height), (5, 2));
        assert_eq!(c.data, vec![32, 33, 34, 35, 36, 42, 43, 44, 45, 46]);
    }

    #[test]
    fn tall_crop_is_rotated() {
        let img = Gray::new(vec![0; 400], 20, 20);
        let (c, rotated) = crop_line(&img, &[[5.0, 0.0], [8.0, 0.0], [8.0, 15.0], [5.0, 15.0]]);
        assert!(rotated);
        assert_eq!((c.width, c.height), (15, 3));
    }

    #[test]
    fn rec_width_has_floor_of_640_and_margin() {
        assert_eq!(rec_width(2.0), 640);
        assert_eq!(rec_width(20.0), 1440);
    }

    #[test]
    fn ctc_collapses_repeats_and_blanks() {
        let chars = ['\0', 'а', 'б', ' '];
        // Столбцы: а а _ а б б _ ' ' б
        let seq = [1, 1, 0, 1, 2, 2, 0, 3, 2];
        let mut probs = vec![0f32; seq.len() * 4];
        for (t, &c) in seq.iter().enumerate() {
            probs[t * 4 + c] = 0.8;
        }
        let r = ctc_decode(&probs, seq.len(), 4, &chars);
        assert_eq!(r.text.iter().collect::<String>(), "ааб б");
        assert_eq!(r.cols, vec![(0, 1), (3, 3), (4, 5), (7, 7), (8, 8)]);
        assert!(close(r.score, 0.8));
    }

    #[test]
    fn words_get_boxes_along_the_line() {
        let rec = RecText { text: "аб в".chars().collect(), cols: vec![(0, 0), (1, 1), (2, 2), (3, 4)], score: 0.9 };
        // 10 столбцов на 100 точек входа; изображение строки — первые 50 точек, вырезано из строки шириной 100
        // и наклонной на странице: от (10, 20) до (210, 40), высота 10.
        let q = [[10.0, 20.0], [210.0, 40.0], [210.0, 50.0], [10.0, 30.0]];
        let w = words(&rec, 10, 100, 50, 100, &q, false);
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].0, "аб");
        // Шаг букв — 5 столбцов на 4 буквы; рамки сдвинуты влево на 0,45 шага (0,5625 столбца).
        assert_eq!(w[0].1.map(|v| v.round()), [10.0, 20.0, 58.0, 16.0]);
        assert_eq!(w[1].0, "в");
        assert_eq!(w[1].1.map(|v| v.round()), [108.0, 30.0, 80.0, 18.0]);
    }
}
