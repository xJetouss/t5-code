//! `String.prototype.localeCompare` as Node's ICU answers it for T5's names and ids, in three
//! levels like ICU: first the base characters (whitespace, punctuation and symbols in ICU's order,
//! currency, digits, letters without case or accents), then accents from left to right, then case
//! (lowercase first) and compatibility forms such as `™`; `ß` is `ss` with an accent. Letters and digits are decomposed
//! (NFKD) the way ICU does. ICU's full order of non-ASCII symbols is approximated by code point.

use std::cmp::Ordering;

use icu_normalizer::DecomposingNormalizerBorrowed;

/// Printable ASCII in ICU root collation order, as Node sorts it, before currency.
const ASCII_ORDER: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~";
const TILDE: u32 = 31;

/// Primary weight groups, in ICU's order.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Group {
    Ascii,
    Symbol,
    Currency,
    Digit,
    Letter,
    Other,
}

/// One collation element: a primary weight (or none for an accent), an accent weight, and a
/// case/variant weight.
struct Element {
    primary: Option<(Group, u32)>,
    secondary: u32,
    tertiary: u32,
}

const UPPER: u32 = 1;
const VARIANT: u32 = 4;

fn is_combining_mark(character: char) -> bool {
    matches!(character as u32, 0x0300..=0x036F | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x20D0..=0x20FF)
}

fn is_currency(character: char) -> bool {
    matches!(character, '$' | '¢' | '£' | '¤' | '¥' | '₠'..='₿')
}

fn primary(character: char) -> (Group, u32) {
    if let Some(index) = ASCII_ORDER.find(character) {
        return (Group::Ascii, index as u32);
    }
    if is_currency(character) {
        return (Group::Currency, character as u32);
    }
    if character.is_ascii_digit() {
        return (Group::Digit, character as u32);
    }
    if let Some(digit) = character.to_digit(10) {
        return (Group::Digit, '0' as u32 + digit);
    }
    if character.is_alphabetic() {
        let lower = character.to_lowercase().next().unwrap_or(character);
        return if lower.is_ascii_lowercase() {
            (Group::Letter, lower as u32)
        } else {
            (Group::Other, lower as u32)
        };
    }
    // ICU puts many symbols among the ASCII ones; this keeps emoji and the like after `~`.
    if (character as u32) < 0x1F000 {
        (Group::Ascii, TILDE)
    } else {
        (Group::Symbol, character as u32)
    }
}

fn elements(text: &str) -> Vec<Element> {
    let nfkd = DecomposingNormalizerBorrowed::new_nfkd();
    let nfd = DecomposingNormalizerBorrowed::new_nfd();
    let mut out = Vec::new();
    for original in text.chars() {
        if original == 'ß' || original == 'ẞ' {
            // An `ss` with an accent-level mark on its first `s`, so it sorts right after `ss`.
            for secondary in [1, 0] {
                out.push(Element {
                    primary: Some((Group::Letter, 's' as u32)),
                    secondary,
                    tertiary: u32::from(original == 'ẞ') * UPPER,
                });
            }
            continue;
        }
        let mut buffer = [0u8; 4];
        let single = original.encode_utf8(&mut buffer);
        let compatible = nfkd.normalize(single);
        // A compatibility form (`™`, `¹`) differs from its canonical decomposition.
        let variant = if compatible != nfd.normalize(single) {
            VARIANT
        } else {
            0
        };
        for character in compatible.chars() {
            if is_combining_mark(character) {
                out.push(Element {
                    primary: None,
                    secondary: character as u32,
                    tertiary: 0,
                });
            } else {
                out.push(Element {
                    primary: Some(primary(character)),
                    secondary: 0,
                    tertiary: variant + u32::from(character.is_uppercase()) * UPPER,
                });
            }
        }
    }
    out
}

pub fn locale_compare(left: &str, right: &str) -> Ordering {
    let (left, right) = (elements(left), elements(right));
    let primaries = |elements: &[Element]| -> Vec<(Group, u32)> {
        elements
            .iter()
            .filter_map(|element| element.primary)
            .collect()
    };
    primaries(&left)
        .cmp(&primaries(&right))
        .then_with(|| {
            let secondaries = |elements: &[Element]| -> Vec<u32> {
                elements.iter().map(|element| element.secondary).collect()
            };
            secondaries(&left).cmp(&secondaries(&right))
        })
        .then_with(|| {
            let tertiaries = |elements: &[Element]| -> Vec<u32> {
                elements.iter().map(|element| element.tertiary).collect()
            };
            tertiaries(&left).cmp(&tertiaries(&right))
        })
}

#[cfg(test)]
mod tests {
    use super::locale_compare;
    use std::cmp::Ordering::*;

    #[test]
    fn matches_node_on_known_pairs() {
        assert_eq!(locale_compare("a-b", "ab"), Less);
        assert_eq!(locale_compare("ab", "a b"), Greater);
        assert_eq!(locale_compare("a1", "aa"), Less);
        assert_eq!(locale_compare("Ab", "aB"), Greater);
        assert_eq!(locale_compare("", "a"), Less);
        assert_eq!(locale_compare("äb", "az"), Less);
        assert_eq!(locale_compare("Ab", "äb"), Less);
        assert_eq!(locale_compare("éa", "eá"), Greater);
        assert_eq!(locale_compare("ß", "ss"), Greater);
        assert_eq!(locale_compare("ßa", "ssb"), Less);
        let mut words = ["a", "A", "b", "B", "aB", "Ab", "ab", "AB"];
        words.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(words, ["a", "A", "ab", "aB", "Ab", "AB", "b", "B"]);
        let mut mixed = ["$", "€", "£", "😀", "~", "0", "a", "ä", "Ä", "ss", "ß"];
        mixed.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(
            mixed,
            ["~", "😀", "$", "£", "€", "0", "a", "ä", "Ä", "ss", "ß"]
        );
    }
}
