//! Runs the published test vectors (`../vectors.json`) through the checker, in process. The file
//! holds inputs and the answers the TypeScript reference gives; this test builds the same request
//! lines the program reads on standard input and requires the same answers.
//!
//! The JSON is read by the small reader below: the file is plain JSON, and a test must not add a
//! dependency to the checker's build.

use std::collections::BTreeMap;

#[derive(Debug, Clone)]
enum Json {
    Null,
    Bool,
    Num(String),
    Str(String),
    Arr(Vec<Json>),
    Obj(BTreeMap<String, Json>),
}

struct Reader<'a> {
    s: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn ws(&mut self) {
        while self.at < self.s.len() && matches!(self.s[self.at], b' ' | b'\n' | b'\r' | b'\t') {
            self.at += 1;
        }
    }

    fn eat(&mut self, c: u8) {
        self.ws();
        assert_eq!(
            self.s[self.at], c,
            "expected {} at byte {}",
            c as char, self.at
        );
        self.at += 1;
    }

    fn word(&mut self, w: &str) {
        assert!(
            self.s[self.at..].starts_with(w.as_bytes()),
            "expected {w} at byte {}",
            self.at
        );
        self.at += w.len();
    }

    fn value(&mut self) -> Json {
        self.ws();
        match self.s[self.at] {
            b'{' => {
                self.at += 1;
                let mut m = BTreeMap::new();
                self.ws();
                if self.s[self.at] == b'}' {
                    self.at += 1;
                    return Json::Obj(m);
                }
                loop {
                    self.ws();
                    let k = self.string();
                    self.eat(b':');
                    let v = self.value();
                    m.insert(k, v);
                    self.ws();
                    match self.s[self.at] {
                        b',' => self.at += 1,
                        b'}' => {
                            self.at += 1;
                            return Json::Obj(m);
                        }
                        c => panic!("unexpected {} in object", c as char),
                    }
                }
            }
            b'[' => {
                self.at += 1;
                let mut v = Vec::new();
                self.ws();
                if self.s[self.at] == b']' {
                    self.at += 1;
                    return Json::Arr(v);
                }
                loop {
                    v.push(self.value());
                    self.ws();
                    match self.s[self.at] {
                        b',' => self.at += 1,
                        b']' => {
                            self.at += 1;
                            return Json::Arr(v);
                        }
                        c => panic!("unexpected {} in array", c as char),
                    }
                }
            }
            b'"' => Json::Str(self.string()),
            b't' => {
                self.word("true");
                Json::Bool
            }
            b'f' => {
                self.word("false");
                Json::Bool
            }
            b'n' => {
                self.word("null");
                Json::Null
            }
            _ => {
                let from = self.at;
                while self.at < self.s.len()
                    && matches!(
                        self.s[self.at],
                        b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9'
                    )
                {
                    self.at += 1;
                }
                Json::Num(String::from_utf8(self.s[from..self.at].to_vec()).unwrap())
            }
        }
    }

    fn string(&mut self) -> String {
        assert_eq!(
            self.s[self.at], b'"',
            "expected a string at byte {}",
            self.at
        );
        self.at += 1;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let c = self.s[self.at];
            self.at += 1;
            match c {
                b'"' => return String::from_utf8(out).expect("the file is UTF-8"),
                b'\\' => {
                    let e = self.s[self.at];
                    self.at += 1;
                    match e {
                        b'n' => out.push(b'\n'),
                        b't' => out.push(b'\t'),
                        b'r' => out.push(b'\r'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'u' => {
                            let hex = std::str::from_utf8(&self.s[self.at..self.at + 4]).unwrap();
                            self.at += 4;
                            let mut code = u32::from_str_radix(hex, 16).unwrap();
                            // A pair of surrogates is one character.
                            if (0xD800..0xDC00).contains(&code)
                                && self.s[self.at..].starts_with(b"\\u")
                            {
                                let low =
                                    std::str::from_utf8(&self.s[self.at + 2..self.at + 6]).unwrap();
                                let low = u32::from_str_radix(low, 16).unwrap();
                                self.at += 6;
                                code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
                            }
                            let ch = char::from_u32(code).expect("a valid character");
                            let mut buf = [0u8; 4];
                            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                        }
                        other => out.push(other),
                    }
                }
                _ => out.push(c),
            }
        }
    }
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(m) => m.get(key),
            _ => None,
        }
    }

    fn text(&self) -> &str {
        match self {
            Json::Str(s) | Json::Num(s) => s,
            other => panic!("not text: {other:?}"),
        }
    }

    fn list(&self) -> &[Json] {
        match self {
            Json::Arr(v) => v,
            other => panic!("not a list: {other:?}"),
        }
    }
}

fn ids(v: &Json) -> String {
    let list: Vec<&str> = v.list().iter().map(Json::text).collect();
    if list.is_empty() {
        "-".into()
    } else {
        list.join(",")
    }
}

fn paid_line(paid: &Json) -> String {
    let items = paid.list();
    if items.is_empty() {
        return "-".into();
    }
    items
        .iter()
        .map(|p| {
            format!(
                "{}|{}|{}",
                p.get("token").unwrap().text(),
                p.get("payee").unwrap().text(),
                p.get("amount").unwrap().text()
            )
        })
        .collect::<Vec<_>>()
        .join(";")
}

/// What the checker must say to the paid request: the reference reading.
fn paid_answer(_vector: &Json, expected: &Json) -> String {
    paid_line(expected.get("paid").unwrap())
}

fn refused(expected: &Json, request: &str) -> bool {
    expected
        .get("refused")
        .map(|r| r.list().iter().any(|x| x.text() == request))
        .unwrap_or(false)
}

/// Ask the checker and compare with the file: a refusal is any answer that starts with `error`.
fn check(id: &str, what: &str, line: &str, expected: Option<String>) {
    let got = digest_check::answer(line);
    match expected {
        None => assert!(got.is_err(), "{id} {what}: expected a refusal, got {got:?}"),
        Some(want) => assert_eq!(got.as_ref().ok(), Some(&want), "{id} {what}"),
    }
}

#[test]
fn the_published_vectors_are_answered_as_published() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors.json");
    let text = std::fs::read_to_string(path).expect("vectors.json is next to Cargo.toml");
    let mut reader = Reader {
        s: text.as_bytes(),
        at: 0,
    };
    let file = reader.value();
    assert_eq!(file.get("version").unwrap().text(), "1");
    let vectors = file.get("vectors").unwrap().list();
    let mut ran = 0usize;
    for v in vectors {
        let id = v.get("id").unwrap().text();
        let kind = v.get("kind").unwrap().text();
        let input = v.get("input").unwrap();
        let expected = v.get("expected").unwrap();
        let field = |name: &str| expected.get(name).unwrap().text().to_string();
        match kind {
            "digest" => {
                let line = format!(
                    "digest {} {} {}",
                    input.get("account").unwrap().text(),
                    ids(input.get("ruleIds").unwrap()),
                    input.get("payload").unwrap().text()
                );
                let want = (!refused(expected, "digest")).then(|| field("digest"));
                check(id, "digest", &line, want);
            }
            "smart" => {
                let pass = hex::encode(input.get("passphrase").unwrap().text());
                let entry = input.get("accountEntry").unwrap().text();
                let line = format!(
                    "entry {pass} {} {entry}",
                    ids(input.get("ruleIds").unwrap())
                );
                let want = (!refused(expected, "hashes")).then(|| {
                    format!(
                        "{} {} {} {} {}",
                        field("payload"),
                        field("digest"),
                        field("account"),
                        field("expiryLedger"),
                        field("contexts")
                    )
                });
                check(id, "hashes", &line, want);
                let want = (!refused(expected, "paid")).then(|| paid_answer(v, expected));
                check(id, "paid", &format!("paid-entry {entry}"), want);
                let want = (!refused(expected, "orders"))
                    .then(|| expected.get("orders").unwrap().text().to_string());
                check(id, "orders", &format!("orders-entry {entry}"), want);
                let want = (!refused(expected, "governance"))
                    .then(|| expected.get("governance").unwrap().text().to_string());
                check(id, "governance", &format!("governance-entry {entry}"), want);
            }
            "classic" => {
                let pass = hex::encode(input.get("passphrase").unwrap().text());
                let envelope = input.get("envelope").unwrap().text();
                let want = (!refused(expected, "hashes")).then(|| field("txHash"));
                check(id, "hashes", &format!("classic {pass} {envelope}"), want);
                let want = (!refused(expected, "paid")).then(|| paid_answer(v, expected));
                check(id, "paid", &format!("paid-classic {envelope}"), want);
                let want = (!refused(expected, "governance"))
                    .then(|| expected.get("governance").unwrap().text().to_string());
                check(
                    id,
                    "governance",
                    &format!("governance-classic {envelope}"),
                    want,
                );
            }
            other => panic!("{id}: unknown kind {other}"),
        }
        ran += 1;
    }
    let total: usize = file
        .get("counts")
        .unwrap()
        .get("total")
        .unwrap()
        .text()
        .parse()
        .unwrap();
    assert_eq!(ran, total, "every vector in the file was run");
    assert!(ran >= 100, "only {ran} vectors");
    println!("vectors.json: Rust ran {ran} vectors");
}
