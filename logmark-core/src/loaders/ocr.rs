//! OCR for PDF pages that have no text layer (scans, "Microsoft Print to PDF").
//! Uses the PDF renderer and OCR engine built into Windows 10/11, so it runs
//! offline with no extra models or DLLs. Pages are split across threads.

use std::path::Path;

/// Pages with less than this many non-space characters are treated as images.
pub const MIN_PAGE_CHARS: usize = 20;

#[cfg(windows)]
pub fn ocr_pdf_pages(path: &Path, pages: &[u32]) -> Result<Vec<(u32, String)>, String> {
    use std::sync::Mutex;

    if pages.is_empty() {
        return Ok(Vec::new());
    }
    let path = absolute_path(path)?;
    let threads = num_cpus::get().clamp(1, 4).min(pages.len());
    let results = Mutex::new(Vec::with_capacity(pages.len()));
    let first_err = Mutex::new(None::<String>);

    std::thread::scope(|s| {
        for t in 0..threads {
            let mine: Vec<u32> = pages.iter().copied().skip(t).step_by(threads).collect();
            let (path, results, first_err) = (&path, &results, &first_err);
            s.spawn(move || match win::ocr_pages(path, &mine) {
                Ok(done) => results.lock().unwrap().extend(done),
                Err(e) => {
                    first_err.lock().unwrap().get_or_insert(e);
                }
            });
        }
    });

    let mut results = results.into_inner().unwrap();
    if results.is_empty() {
        if let Some(e) = first_err.into_inner().unwrap() {
            return Err(e);
        }
    }
    results.sort_by_key(|(p, _)| *p);
    Ok(results)
}

#[cfg(windows)]
pub fn pdf_page_count(path: &Path) -> Result<u32, String> {
    win::page_count(&absolute_path(path)?)
}

#[cfg(not(windows))]
pub fn pdf_page_count(_path: &Path) -> Result<u32, String> {
    Err("OCR of image-only PDFs is only available on Windows".into())
}

#[cfg(not(windows))]
pub fn ocr_pdf_pages(_path: &Path, _pages: &[u32]) -> Result<Vec<(u32, String)>, String> {
    Err("OCR of image-only PDFs is only available on Windows".into())
}

/// Windows APIs reject the `\\?\` prefix that `canonicalize` adds.
#[cfg(windows)]
fn absolute_path(path: &Path) -> Result<String, String> {
    let abs = std::path::absolute(path).map_err(|e| format!("Cannot resolve {}: {}", path.display(), e))?;
    let s = abs.to_string_lossy().to_string();
    Ok(s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s))
}

#[cfg(windows)]
mod win {
    use windows::core::HSTRING;
    use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::StorageFile;
    use windows::Storage::Streams::InMemoryRandomAccessStream;
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

    fn err(what: &str) -> impl Fn(windows::core::Error) -> String + '_ {
        move |e| format!("OCR: {} failed: {}", what, e.message())
    }

    fn open(path: &str) -> Result<PdfDocument, String> {
        // Already-initialised threads return S_FALSE / RPC_E_CHANGED_MODE; both are fine.
        let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
        let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(path))
            .and_then(|op| op.get())
            .map_err(err("opening the PDF"))?;
        PdfDocument::LoadFromFileAsync(&file).and_then(|op| op.get()).map_err(err("loading the PDF"))
    }

    pub fn page_count(path: &str) -> Result<u32, String> {
        open(path)?.PageCount().map_err(err("reading the page count"))
    }

    /// OCR the given 1-based pages. Pages that yield no text are skipped.
    pub fn ocr_pages(path: &str, pages: &[u32]) -> Result<Vec<(u32, String)>, String> {
        let doc = open(path)?;
        let engine = OcrEngine::TryCreateFromUserProfileLanguages()
            .map_err(|_| "OCR: no Windows OCR language pack is installed".to_string())?;
        let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600).min(2600) as f64;
        let count = doc.PageCount().map_err(err("reading the page count"))?;

        let mut out = Vec::with_capacity(pages.len());
        for &p in pages {
            if p == 0 || p > count {
                continue;
            }
            let page = doc.GetPage(p - 1).map_err(err("opening a page"))?;
            // Scale so the longer side fills the OCR engine's maximum image size.
            let size = page.Size().map_err(err("reading the page size"))?;
            let longest = (size.Width.max(size.Height) as f64).max(1.0);
            let scale = (max_dim / longest).min(3.0);
            let opts = PdfPageRenderOptions::new().map_err(err("render options"))?;
            opts.SetDestinationWidth((size.Width as f64 * scale) as u32).map_err(err("render options"))?;
            opts.SetDestinationHeight((size.Height as f64 * scale) as u32).map_err(err("render options"))?;

            let stream = InMemoryRandomAccessStream::new().map_err(err("creating a buffer"))?;
            page.RenderWithOptionsToStreamAsync(&stream, &opts)
                .and_then(|op| op.get())
                .map_err(err("rendering a page"))?;
            let decoder = BitmapDecoder::CreateAsync(&stream).and_then(|op| op.get()).map_err(err("decoding a page"))?;
            let bitmap = decoder.GetSoftwareBitmapAsync().and_then(|op| op.get()).map_err(err("decoding a page"))?;
            let result = engine.RecognizeAsync(&bitmap).and_then(|op| op.get()).map_err(err("recognising text"))?;

            let mut text = String::new();
            for line in result.Lines().map_err(err("reading lines"))? {
                text.push_str(&line.Text().map_err(err("reading lines"))?.to_string_lossy());
                text.push('\n');
            }
            if !text.trim().is_empty() {
                out.push((p, text));
            }
        }
        Ok(out)
    }
}
