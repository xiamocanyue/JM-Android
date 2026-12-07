//! Putting a page back together.
//!
//! JM stores every page cut into `num` horizontal strips, written bottom strip
//! first. [`descramble_image_bytes`] undoes exactly that. `num` comes from
//! [`crate::paths::segmentation_num`]; a wrong `num` still produces a valid image,
//! just a shredded one, which is why this file is kept free of Tauri types — the
//! standalone harness in `jmwork/pathcheck` includes it and runs both the round-trip
//! test below and a real-page check, on a machine where the crate's own test binary
//! cannot start (it links the WebView2 stack).

use std::io::Cursor;
use std::sync::atomic::{AtomicBool, Ordering};

use image::ImageFormat;

/// No cancellation; see [`descramble_image_bytes_with_cancel`].
pub fn descramble_image_bytes(bytes: &[u8], num: i64) -> Result<(Vec<u8>, ImageFormat), String> {
    descramble_image_bytes_with_cancel(bytes, num, None)
}

/// Reassembles one page. GIFs and pages with `num <= 1` pass through unchanged.
/// Scrambled pages become quality-85 JPEGs, except that PNGs with transparent
/// pixels stay PNGs.
pub fn descramble_image_bytes_with_cancel(
    bytes: &[u8],
    num: i64,
    cancel: Option<&AtomicBool>,
) -> Result<(Vec<u8>, ImageFormat), String> {
    let fmt_in = image::guess_format(bytes).ok();
    if fmt_in == Some(ImageFormat::Gif) {
        return Ok((bytes.to_vec(), ImageFormat::Gif));
    }
    if num <= 1 {
        return Ok((bytes.to_vec(), fmt_in.unwrap_or(ImageFormat::Jpeg)));
    }

    let img = image::load_from_memory(bytes).map_err(|e| format!("decode image failed: {e}"))?;

    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let num_u32 = num as u32;
    if num_u32 <= 1 || h == 0 || w == 0 {
        return Ok((bytes.to_vec(), fmt_in.unwrap_or(ImageFormat::Jpeg)));
    }

    // Equal strips, with the remainder belonging to the *last* stored strip — which
    // is the first strip of the finished page.
    let rem = h % num_u32;
    let copy_height = h / num_u32;

    let mut blocks: Vec<(u32, u32)> = Vec::with_capacity(num_u32 as usize);
    let mut total_h = 0u32;
    for i in 0..num_u32 {
        let mut end = copy_height * (i + 1);
        if i == num_u32 - 1 {
            end += rem;
        }
        blocks.push((total_h, end));
        total_h = end;
    }

    let src = rgba.as_raw();
    let mut dst = vec![0u8; src.len()];
    let row_bytes = (w * 4) as usize;

    let mut y = 0u32;
    for (start, end) in blocks.into_iter().rev() {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err("cancelled".to_string());
        }
        let seg_h = end.saturating_sub(start);
        for dy in 0..seg_h {
            if dy % 64 == 0 && cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Err("cancelled".to_string());
            }
            let src_y = start + dy;
            let dst_y = y + dy;
            let src_off = (src_y as usize) * row_bytes;
            let dst_off = (dst_y as usize) * row_bytes;
            dst[dst_off..dst_off + row_bytes].copy_from_slice(&src[src_off..src_off + row_bytes]);
        }
        y += seg_h;
    }

    let out_rgba = image::RgbaImage::from_raw(w, h, dst).ok_or("image buffer create failed")?;

    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err("cancelled".to_string());
    }

    let mut out_bytes = Vec::new();
    if fmt_in == Some(ImageFormat::Png) && has_transparency(&out_rgba) {
        image::DynamicImage::ImageRgba8(out_rgba)
            .write_to(&mut Cursor::new(&mut out_bytes), ImageFormat::Png)
            .map_err(|e| format!("encode image failed: {e}"))?;
        return Ok((out_bytes, ImageFormat::Png));
    }

    let rgb = image::DynamicImage::ImageRgba8(out_rgba).into_rgb8();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out_bytes, 85)
        .encode_image(&rgb)
        .map_err(|e| format!("encode image failed: {e}"))?;
    Ok((out_bytes, ImageFormat::Jpeg))
}

fn has_transparency(rgba: &image::RgbaImage) -> bool {
    rgba.pixels().any(|pixel| pixel.0[3] < 255)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, Rgb, RgbImage, Rgba, RgbaImage};

    /// Build the stored form of a synthetic page: strips bottom-first, with the
    /// remainder on the page's first strip (the last one stored).
    fn scramble(original: &RgbaImage, num: u32) -> RgbaImage {
        let (w, h) = original.dimensions();
        let copy_height = h / num;
        let rem = h % num;

        let mut bounds = Vec::new();
        let mut total = 0u32;
        for i in 0..num {
            let len = copy_height + if i == 0 { rem } else { 0 };
            bounds.push((total, total + len));
            total += len;
        }
        assert_eq!(total, h);

        let mut stored = RgbaImage::new(w, h);
        let mut y = 0u32;
        for (start, end) in bounds.iter().rev() {
            for dy in 0..(end - start) {
                for x in 0..w {
                    stored.put_pixel(x, y + dy, *original.get_pixel(x, start + dy));
                }
            }
            y += end - start;
        }
        stored
    }

    fn encode(img: DynamicImage, fmt: ImageFormat) -> Vec<u8> {
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), fmt)
            .expect("encode image");
        out
    }

    fn assert_page_becomes_jpeg(input_format: ImageFormat, alpha: u8) {
        // The first of four strips has one extra row. Fine texture makes the
        // lossless inputs larger than JPEG, and distinct brightness shows strip order.
        let (w, h, num) = (128, 129, 4);
        let mut noise = 0x1020_3040u32;
        let original = RgbaImage::from_fn(w, h, |_, y| {
            noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let value = 20 + 60 * (y.saturating_sub(1) / 32) as u8 + (noise >> 27) as u8;
            Rgba([value, value, value, alpha])
        });
        let stored = encode(
            DynamicImage::ImageRgba8(scramble(&original, num)),
            input_format,
        );
        let (out, fmt) = descramble_image_bytes(&stored, i64::from(num)).expect("descramble");
        assert_eq!(fmt, ImageFormat::Jpeg);
        assert_eq!(image::guess_format(&out).unwrap(), ImageFormat::Jpeg);
        let legacy_png = encode(DynamicImage::ImageRgba8(original.clone()), ImageFormat::Png);
        assert!(out.len() < legacy_png.len());
        assert!(out.len() < stored.len());

        let decoded = image::load_from_memory(&out)
            .expect("decode result")
            .to_rgb8();
        assert_eq!(decoded.dimensions(), (w, h));
        for (decoded, original) in decoded.pixels().zip(original.pixels()) {
            for (&actual, &expected) in decoded.0.iter().zip(&original.0[..3]) {
                assert!(actual.abs_diff(expected) <= 25, "{actual} vs {expected}");
            }
        }
    }

    #[test]
    fn opaque_png_becomes_jpeg_with_strips_in_order() {
        assert_page_becomes_jpeg(ImageFormat::Png, 255);
    }

    #[test]
    fn webp_becomes_jpeg_with_strips_in_order() {
        for alpha in [255, 254] {
            assert_page_becomes_jpeg(ImageFormat::WebP, alpha);
        }
    }

    #[test]
    fn transparent_png_preserves_exact_rgba_and_strip_order() {
        let (w, h, num) = (4, 9, 4);
        let original = RgbaImage::from_fn(w, h, |x, y| {
            let alpha = if x == 1 && y == 7 { 254 } else { 255 };
            Rgba([x as u8, y as u8, (y * 7) as u8, alpha])
        });
        let stored = encode(
            DynamicImage::ImageRgba8(scramble(&original, num)),
            ImageFormat::Png,
        );
        let (out, fmt) = descramble_image_bytes(&stored, i64::from(num)).expect("descramble");
        assert_eq!(fmt, ImageFormat::Png);
        assert_eq!(image::guess_format(&out).unwrap(), ImageFormat::Png);
        assert_eq!(image::load_from_memory(&out).unwrap().to_rgba8(), original);
    }

    #[test]
    fn an_unscrambled_page_is_passed_through_untouched() {
        let original = RgbImage::from_fn(3, 5, |x, y| Rgb([x as u8, y as u8, 9]));
        let png = encode(DynamicImage::ImageRgb8(original), ImageFormat::Png);

        for num in [0i64, 1] {
            let (out, fmt) = descramble_image_bytes(&png, num).expect("passthrough");
            assert_eq!(fmt, ImageFormat::Png);
            assert_eq!(out, png, "num={num} must not re-encode the page");
        }
    }

    #[test]
    fn gif_is_passed_through_even_with_multiple_strips() {
        let mut gif = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
            for color in [Rgba([255, 0, 0, 255]), Rgba([0, 0, 255, 255])] {
                let frame = image::Frame::new(RgbaImage::from_pixel(4, 12, color));
                encoder.encode_frame(frame).expect("encode GIF frame");
            }
        }

        let (out, fmt) = descramble_image_bytes(&gif, 10).expect("passthrough GIF");
        assert_eq!(fmt, ImageFormat::Gif);
        assert_eq!(out, gif);
    }

    #[test]
    fn unscrambled_webp_is_passed_through_untouched() {
        let original = RgbaImage::from_pixel(3, 5, Rgba([10, 20, 30, 128]));
        let webp = encode(DynamicImage::ImageRgba8(original), ImageFormat::WebP);
        for num in [-1, 0, 1] {
            let (out, fmt) = descramble_image_bytes(&webp, num).expect("passthrough WebP");
            assert_eq!(fmt, ImageFormat::WebP);
            assert_eq!(out, webp);
        }
    }

    #[test]
    fn a_failed_page_reports_the_decode_error() {
        let err = descramble_image_bytes(b"not an image", 4).expect_err("should fail");
        assert!(err.contains("decode image failed"), "unexpected error: {err}");
    }
}
