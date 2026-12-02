//! The arrays of a NumPy `.npz` archive, read without NumPy.
//!
//! An `.npz` is a zip archive with one `.npy` file per array, stored or deflated (`numpy.savez_compressed`),
//! with zip64 records for the large members. The archive is read by the `zip` crate; the `.npy` format is
//! parsed here:
//!
//! ```text
//! "\x93NUMPY" major minor
//! header length: u16 little-endian (version 1) or u32 little-endian (versions 2 and 3)
//! header: a Python dict literal, {'descr': '<i8', 'fortran_order': False, 'shape': (216001, 4), }, padded
//! the elements, in C order
//! ```
//!
//! Only the element types the real tapes use are accepted: `|i1`, `|u1`, `<i4`, `<i8` (and `|b1` as bytes).
//! A column is read as a stream, in blocks, so the largest arrays never have to be held in memory at once.

use anyhow::{bail, ensure, Context, Result};
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

/// Element type of a `.npy` array.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dtype {
    /// `|i1`.
    I8,
    /// `|u1` (also `|b1`).
    U8,
    /// `<i4`.
    I32,
    /// `<i8`.
    I64,
}

impl Dtype {
    /// Bytes of one element.
    pub fn size(self) -> usize {
        match self {
            Dtype::I8 | Dtype::U8 => 1,
            Dtype::I32 => 4,
            Dtype::I64 => 8,
        }
    }

    fn parse(descr: &str) -> Result<Dtype> {
        Ok(match descr {
            "|i1" | "i1" => Dtype::I8,
            "|u1" | "u1" | "|b1" => Dtype::U8,
            "<i4" => Dtype::I32,
            "<i8" => Dtype::I64,
            other => bail!("unsupported element type {other:?} (only |i1, |u1, <i4 and <i8)"),
        })
    }
}

/// The header of a `.npy` array.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    /// Element type.
    pub dtype: Dtype,
    /// Shape (C order).
    pub shape: Vec<usize>,
}

impl Header {
    /// Number of elements.
    pub fn len(&self) -> usize {
        self.shape.iter().product()
    }

    /// Whether the array has no element.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// The value of `key` in the header dict: the text after `'key':` up to the next top-level `,` or `}`.
fn dict_value<'a>(text: &'a str, key: &str) -> Result<&'a str> {
    let pat = format!("'{key}':");
    let at = text
        .find(&pat)
        .with_context(|| format!("the .npy header has no {key:?}"))?
        + pat.len();
    let rest = text[at..].trim_start();
    let mut depth = 0i32;
    for (i, c) in rest.char_indices() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            ',' | '}' if depth == 0 => return Ok(rest[..i].trim()),
            _ => {}
        }
        if depth < 0 {
            bail!("unbalanced value of {key:?} in the .npy header");
        }
    }
    bail!("the value of {key:?} in the .npy header does not end")
}

/// Parses the text of a `.npy` header dict.
///
/// # Errors
/// Fails if the header is not the dict NumPy writes, the array is in Fortran order or the element type is
/// not supported.
pub fn parse_dict(text: &str) -> Result<Header> {
    let descr = dict_value(text, "descr")?;
    let descr = descr
        .strip_prefix('\'')
        .and_then(|d| d.strip_suffix('\''))
        .with_context(|| format!("descr {descr:?} is not a string"))?;
    let dtype = Dtype::parse(descr)?;
    let fortran = dict_value(text, "fortran_order")?;
    ensure!(fortran == "False", "arrays in Fortran order are not supported");
    let shape = dict_value(text, "shape")?;
    let inner = shape
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .with_context(|| format!("shape {shape:?} is not a tuple"))?;
    let shape = inner
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.parse::<usize>().with_context(|| format!("bad dimension {s:?}")))
        .collect::<Result<Vec<_>>>()?;
    let bytes = shape
        .iter()
        .try_fold(dtype.size(), |n, &d| n.checked_mul(d))
        .with_context(|| format!("shape {shape:?} is too large"))?;
    ensure!(u64::try_from(bytes).is_ok(), "shape {shape:?} is too large");
    Ok(Header { dtype, shape })
}

/// Reads the preamble and the header of a `.npy` stream, leaving `r` at the first element.
///
/// # Errors
/// Fails if the stream is not a `.npy` array of a supported type.
pub fn read_header<R: Read>(r: &mut R) -> Result<Header> {
    read_header_len(r).map(|(h, _)| h)
}

/// [`read_header`], with the number of bytes the preamble and the header took.
fn read_header_len<R: Read>(r: &mut R) -> Result<(Header, u64)> {
    let mut pre = [0u8; 8];
    r.read_exact(&mut pre).context("reading the .npy preamble")?;
    ensure!(&pre[..6] == b"\x93NUMPY", "not a .npy array (bad magic)");
    let (len, field) = match pre[6] {
        1 => {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            (usize::from(u16::from_le_bytes(b)), 2)
        }
        2 | 3 => {
            let mut b = [0u8; 4];
            r.read_exact(&mut b)?;
            (u32::from_le_bytes(b) as usize, 4)
        }
        v => bail!(".npy version {v} is not supported"),
    };
    ensure!(len <= 1 << 20, "the .npy header is implausibly long");
    let mut head = vec![0u8; len];
    r.read_exact(&mut head).context("reading the .npy header")?;
    let text = std::str::from_utf8(&head).context("the .npy header is not text")?;
    Ok((parse_dict(text)?, (8 + field + len) as u64))
}

/// One array read as a stream of elements.
pub struct Column<R: Read> {
    r: R,
    /// The header of the array.
    pub header: Header,
    left: usize,
    buf: Vec<u8>,
}

/// Elements read per block.
const BLOCK: usize = 1 << 16;

impl<R: Read> Column<R> {
    /// Opens the array that `r` holds.
    ///
    /// # Errors
    /// See [`read_header`].
    pub fn new(mut r: R) -> Result<Column<R>> {
        let header = read_header(&mut r)?;
        let left = header.len();
        Ok(Column {
            r,
            header,
            left,
            buf: Vec::new(),
        })
    }

    /// Opens the array that `r` holds, `size` bytes long in all: the shape the header declares must fit in
    /// them, so that a malformed header cannot ask for more memory than the member holds.
    ///
    /// # Errors
    /// See [`read_header`]; also fails if the shape needs more bytes than `size`.
    pub fn sized(mut r: R, size: u64) -> Result<Column<R>> {
        let (header, head) = read_header_len(&mut r)?;
        let left = header.len();
        // `parse_dict` checked that the product fits in a `u64`
        let need = (left * header.dtype.size()) as u64;
        ensure!(
            head.checked_add(need).is_some_and(|n| n <= size),
            "the header declares shape {:?} ({need} bytes of data), more than the {size} bytes of the array",
            header.shape
        );
        Ok(Column {
            r,
            header,
            left,
            buf: Vec::new(),
        })
    }

    /// Elements not yet read.
    pub fn left(&self) -> usize {
        self.left
    }

    /// Appends up to `max` elements to `out`, as `i64`; returns how many.
    ///
    /// # Errors
    /// Fails if the stream ends before the array does.
    pub fn read_i64(&mut self, out: &mut Vec<i64>, max: usize) -> Result<usize> {
        let n = max.min(self.left);
        if n == 0 {
            return Ok(0);
        }
        let size = self.header.dtype.size();
        self.buf.resize(n * size, 0);
        self.r
            .read_exact(&mut self.buf)
            .context("the .npy array ends before its last element")?;
        out.reserve(n);
        match self.header.dtype {
            Dtype::I8 => out.extend(self.buf.iter().map(|&b| i64::from(b as i8))),
            Dtype::U8 => out.extend(self.buf.iter().map(|&b| i64::from(b))),
            Dtype::I32 => out.extend(
                self.buf
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|c| i64::from(i32::from_le_bytes(*c))),
            ),
            Dtype::I64 => out.extend(self.buf.as_chunks::<8>().0.iter().map(|c| i64::from_le_bytes(*c))),
        }
        self.left -= n;
        Ok(n)
    }

    /// Every element left, as `i64`.
    ///
    /// # Errors
    /// See [`Column::read_i64`].
    pub fn read_all_i64(mut self) -> Result<Vec<i64>> {
        let mut out = Vec::with_capacity(self.left.min(1 << 20));
        while self.left > 0 {
            self.read_i64(&mut out, BLOCK)?;
        }
        Ok(out)
    }

    /// The raw bytes of every element left (for `|u1` arrays such as the JSON of `meta`).
    ///
    /// # Errors
    /// Fails if the array is not of bytes or the stream ends early.
    pub fn read_all_bytes(mut self) -> Result<Vec<u8>> {
        ensure!(
            matches!(self.header.dtype, Dtype::U8 | Dtype::I8),
            "the array is not of bytes"
        );
        let mut out = vec![0u8; self.left];
        self.r.read_exact(&mut out).context("the .npy array ends early")?;
        self.left = 0;
        Ok(out)
    }
}

/// A buffered stream of the elements of one column, one at a time.
pub struct Cursor<R: Read> {
    col: Column<R>,
    block: Vec<i64>,
    at: usize,
}

impl<R: Read> Cursor<R> {
    /// A cursor over `col`.
    pub fn new(col: Column<R>) -> Cursor<R> {
        Cursor {
            col,
            block: Vec::new(),
            at: 0,
        }
    }

    /// Elements not yet taken.
    pub fn left(&self) -> usize {
        self.col.left() + (self.block.len() - self.at)
    }

    /// The next element without taking it.
    ///
    /// # Errors
    /// See [`Column::read_i64`].
    pub fn peek(&mut self) -> Result<Option<i64>> {
        if self.at == self.block.len() {
            self.block.clear();
            self.at = 0;
            if self.col.read_i64(&mut self.block, BLOCK)? == 0 {
                return Ok(None);
            }
        }
        Ok(Some(self.block[self.at]))
    }

    /// Takes the next element.
    ///
    /// # Errors
    /// See [`Column::read_i64`].
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Result<Option<i64>> {
        let v = self.peek()?;
        if v.is_some() {
            self.at += 1;
        }
        Ok(v)
    }
}

/// An open `.npz` archive.
pub struct Npz {
    path: PathBuf,
    archive: zip::ZipArchive<BufReader<File>>,
}

impl Npz {
    /// Opens an archive. The path must have passed the seal guard.
    ///
    /// # Errors
    /// Fails if the file cannot be opened or is not a zip archive.
    pub fn open(path: &Path) -> Result<Npz> {
        let f = File::open(path).with_context(|| format!("opening {}", path.display()))?;
        let archive = zip::ZipArchive::new(BufReader::with_capacity(1 << 16, f))
            .with_context(|| format!("{} is not a zip archive", path.display()))?;
        Ok(Npz {
            path: path.to_path_buf(),
            archive,
        })
    }

    /// The names of the arrays (members without their `.npy`).
    pub fn names(&self) -> Vec<String> {
        self.archive
            .file_names()
            .filter_map(|n| n.strip_suffix(".npy"))
            .map(str::to_string)
            .collect()
    }

    /// The array `name` as a stream.
    ///
    /// # Errors
    /// Fails if the archive has no such array or its header is not valid.
    pub fn column(&mut self, name: &str) -> Result<Column<zip::read::ZipFile<'_, BufReader<File>>>> {
        let member = format!("{name}.npy");
        let f = self
            .archive
            .by_name(&member)
            .with_context(|| format!("{} has no array {name:?}", self.path.display()))?;
        let size = f.size();
        Column::sized(f, size).with_context(|| format!("array {name:?} of {}", self.path.display()))
    }

    /// The array `name` as `i64`, with its header.
    ///
    /// # Errors
    /// See [`Npz::column`].
    pub fn read_i64(&mut self, name: &str) -> Result<(Header, Vec<i64>)> {
        let col = self.column(name)?;
        let h = col.header.clone();
        Ok((h, col.read_all_i64()?))
    }

    /// The array `name` as bytes.
    ///
    /// # Errors
    /// See [`Npz::column`].
    pub fn read_bytes(&mut self, name: &str) -> Result<Vec<u8>> {
        self.column(name)?.read_all_bytes()
    }
}

/// Writes `.npz` archives (tests and fixtures): every array deflated, with zip64 records as NumPy writes them.
pub mod write {
    use super::Dtype;
    use anyhow::Result;
    use std::io::Write;
    use std::path::Path;

    /// The `.npy` bytes of a one- or two-dimensional array of `values` stored as `dtype`.
    pub fn npy(dtype: Dtype, shape: &[usize], values: &[i64]) -> Vec<u8> {
        let descr = match dtype {
            Dtype::I8 => "|i1",
            Dtype::U8 => "|u1",
            Dtype::I32 => "<i4",
            Dtype::I64 => "<i8",
        };
        let dims = match shape {
            [n] => format!("({n},)"),
            _ => format!(
                "({})",
                shape.iter().map(ToString::to_string).collect::<Vec<_>>().join(", ")
            ),
        };
        let mut head = format!("{{'descr': '{descr}', 'fortran_order': False, 'shape': {dims}, }}");
        // NumPy pads the header with spaces and a newline to a multiple of 64 bytes
        while (10 + head.len() + 1) % 64 != 0 {
            head.push(' ');
        }
        head.push('\n');
        let mut out = b"\x93NUMPY\x01\x00".to_vec();
        out.extend_from_slice(&(head.len() as u16).to_le_bytes());
        out.extend_from_slice(head.as_bytes());
        for &v in values {
            match dtype {
                Dtype::I8 => out.push(v as i8 as u8),
                Dtype::U8 => out.push(v as u8),
                Dtype::I32 => out.extend_from_slice(&(v as i32).to_le_bytes()),
                Dtype::I64 => out.extend_from_slice(&v.to_le_bytes()),
            }
        }
        out
    }

    /// Writes an archive with the given members (`name` without `.npy`, the `.npy` bytes).
    ///
    /// # Errors
    /// Fails on any I/O error.
    pub fn npz(path: &Path, members: &[(&str, Vec<u8>)]) -> Result<()> {
        let f = std::fs::File::create(path)?;
        let mut z = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .large_file(true);
        for (name, bytes) in members {
            z.start_file(format!("{name}.npy"), opts)?;
            z.write_all(bytes)?;
        }
        z.finish()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_of_every_version_and_type_are_read() {
        let h = parse_dict("{'descr': '<i8', 'fortran_order': False, 'shape': (216001, 4), }").unwrap();
        assert_eq!(h.dtype, Dtype::I64);
        assert_eq!(h.shape, vec![216_001, 4]);
        assert_eq!(h.len(), 864_004);
        let h = parse_dict("{'descr': '|u1', 'fortran_order': False, 'shape': (7,), }").unwrap();
        assert_eq!((h.dtype, h.shape.clone()), (Dtype::U8, vec![7]));
        let h = parse_dict("{'descr': '<i4', 'fortran_order': False, 'shape': (), }").unwrap();
        assert_eq!(h.len(), 1);
        assert!(parse_dict("{'descr': '<f8', 'fortran_order': False, 'shape': (3,), }").is_err());
        assert!(parse_dict("{'descr': '>i8', 'fortran_order': False, 'shape': (3,), }").is_err());
        assert!(parse_dict("{'descr': '<i8', 'fortran_order': True, 'shape': (3,), }").is_err());
        // version 2: a u32 header length
        let v1 = write::npy(Dtype::I32, &[3], &[1, -2, 3]);
        let head_len = u16::from_le_bytes([v1[8], v1[9]]) as usize;
        let mut v2 = b"\x93NUMPY\x02\x00".to_vec();
        v2.extend_from_slice(&(head_len as u32).to_le_bytes());
        v2.extend_from_slice(&v1[10..]);
        for bytes in [v1, v2] {
            let col = Column::new(&bytes[..]).unwrap();
            assert_eq!(col.read_all_i64().unwrap(), vec![1, -2, 3]);
        }
    }

    #[test]
    fn deflated_zip64_members_round_trip() {
        let dir = std::env::temp_dir().join(format!("mldash-npy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.npz");
        let big: Vec<i64> = (0..200_000).map(|i| i * 7 - 3).collect();
        write::npz(
            &path,
            &[
                ("a", write::npy(Dtype::I64, &[big.len()], &big)),
                ("s", write::npy(Dtype::I8, &[4], &[1, -1, 0, 1])),
                ("m", write::npy(Dtype::U8, &[2], &[123, 125])),
            ],
        )
        .unwrap();
        let mut z = Npz::open(&path).unwrap();
        let mut names = z.names();
        names.sort();
        assert_eq!(names, ["a", "m", "s"]);
        assert_eq!(z.read_i64("a").unwrap().1, big);
        assert_eq!(z.read_i64("s").unwrap().1, vec![1, -1, 0, 1]);
        assert_eq!(z.read_bytes("m").unwrap(), b"{}".to_vec());
        // a cursor walks a column block by block
        let mut c = Cursor::new(z.column("a").unwrap());
        let mut n = 0;
        while let Some(v) = c.next().unwrap() {
            assert_eq!(v, big[n]);
            n += 1;
        }
        assert_eq!(n, big.len());
        drop(c);
        assert!(z.column("nope").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_shape_larger_than_the_member_is_refused_before_anything_is_reserved() {
        let dir = std::env::temp_dir().join(format!("mldash-npy-shape-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.npz");
        // a header that declares 2^40 elements of 8 bytes over three of them
        let mut lie = write::npy(Dtype::I64, &[3], &[1, 2, 3]);
        let text = String::from_utf8_lossy(&lie[10..]).into_owned();
        let forged = text.replacen("(3,)", "(1099511627776,)", 1);
        let pad = forged.len() - text.len();
        let forged = forged.replacen(&" ".repeat(pad + 1), " ", 1);
        assert_eq!(forged.len(), text.len());
        lie.truncate(10);
        lie.extend_from_slice(forged.as_bytes());
        lie.extend_from_slice(&[0u8; 24]);
        write::npz(&path, &[("a", lie)]).unwrap();
        let mut z = Npz::open(&path).unwrap();
        let e = z.column("a").err().expect("the shape is refused");
        assert!(format!("{e:#}").contains("more than the"), "{e:#}");
        assert!(z.read_i64("a").is_err());
        // a shape whose size overflows
        assert!(parse_dict("{'descr': '<i8', 'fortran_order': False, 'shape': (4294967296, 4294967296), }").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
