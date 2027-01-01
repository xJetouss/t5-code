//! LaTeX formulas as Unicode text, for apps that draw no formulas of their own: `\frac{a}{b}`
//! reads a/b, `x^2` reads x², `\alpha` reads α. What has no such character keeps its name.

/// The formula as text; rows of a matrix or of aligned equations become lines.
pub fn to_unicode(latex: &str) -> String {
    let mut reader = Reader { rest: latex.trim() };
    let text = reader.until(None);
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect();
    lines.join("\n")
}

/// `text` raised or lowered, when every character has such a form.
pub fn script(text: &str, raised: bool) -> Option<String> {
    let (plain, small) = if raised {
        ("0123456789+-−=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW′αβγδθ*",
         "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ′ᵅᵝᵞᵟᶿ*")
    } else {
        ("0123456789+-−=()aehijklmnoprstuvxβγρφχ", "₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓᵦᵧᵨᵩᵪ")
    };
    text.chars()
        .filter(|ch| *ch != ' ')
        .map(|ch| plain.chars().position(|c| c == ch).and_then(|at| small.chars().nth(at)))
        .collect()
}

struct Reader<'a> {
    rest: &'a str,
}

impl Reader<'_> {
    fn next(&mut self) -> Option<char> {
        let ch = self.rest.chars().next()?;
        self.rest = &self.rest[ch.len_utf8()..];
        Some(ch)
    }

    fn until(&mut self, end: Option<char>) -> String {
        let mut out = String::new();
        while let Some(ch) = self.next() {
            if Some(ch) == end {
                break;
            }
            self.one(ch, &mut out);
        }
        out
    }

    fn one(&mut self, ch: char, out: &mut String) {
        match ch {
            '\\' => self.command(out),
            '{' => out.push_str(&self.until(Some('}'))),
            '^' | '_' => {
                let text = self.argument();
                let text = text.trim();
                match script(text, ch == '^') {
                    Some(small) => out.push_str(&small),
                    None if ch == '^' && matches!(text, "∘" | "°") => out.push('°'),
                    None => {
                        out.push(ch);
                        out.push_str(&grouped(text));
                    }
                }
            }
            '&' | '~' | '\n' => out.push(' '),
            '-' => out.push('−'),
            '\'' => out.push('′'),
            '}' | '$' => {}
            other => out.push(other),
        }
    }

    /// What a command or `^` applies to: a group, a command or one character.
    fn argument(&mut self) -> String {
        self.rest = self.rest.trim_start();
        let mut out = String::new();
        if let Some(ch) = self.next() {
            self.one(ch, &mut out);
        }
        out
    }

    /// `[…]` after a command.
    fn option(&mut self) -> Option<String> {
        self.rest.starts_with('[').then(|| {
            self.next();
            self.until(Some(']'))
        })
    }

    /// `{…}` as written.
    fn raw_group(&mut self) -> String {
        let Some(inner) = self.rest.trim_start().strip_prefix('{') else {
            return self.argument();
        };
        let mut depth = 1;
        let end = inner.char_indices().find(|(_, ch)| {
            depth += match ch {
                '{' => 1,
                '}' => -1,
                _ => 0,
            };
            depth == 0
        });
        let end = end.map_or(inner.len(), |(at, _)| at);
        self.rest = inner[end..].strip_prefix('}').unwrap_or_default();
        inner[..end].to_owned()
    }

    fn command(&mut self, out: &mut String) {
        let length = self.rest.chars().take_while(char::is_ascii_alphabetic).count();
        if length == 0 {
            match self.next() {
                Some('\\') => {
                    self.option();
                    out.push('\n');
                }
                Some(',' | ';' | ':' | ' ') => out.push(' '),
                Some('|') => out.push('‖'),
                Some('!') | None => {}
                Some(other) => out.push(other),
            }
            return;
        }
        let name = &self.rest[..length];
        self.rest = &self.rest[length..];
        match name {
            "frac" | "dfrac" | "tfrac" | "cfrac" => {
                let (over, under) = (self.argument(), self.argument());
                out.push_str(&format!("{}/{}", grouped(&over), grouped(&under)));
            }
            "binom" => {
                let (n, k) = (self.argument(), self.argument());
                out.push_str(&format!("C({n}, {k})"));
            }
            "sqrt" => {
                match self.option().as_deref() {
                    Some("3") => out.push('∛'),
                    Some("4") => out.push('∜'),
                    Some(degree) => {
                        out.push_str(&script(degree, true).unwrap_or_else(|| format!("{degree} ")));
                        out.push('√');
                    }
                    None => out.push('√'),
                }
                let inner = self.argument();
                out.push_str(&grouped(&inner));
            }
            "text" | "textbf" | "textit" | "textrm" | "texttt" | "mbox" | "operatorname" => {
                out.push_str(&self.raw_group())
            }
            "mathrm" | "mathbf" | "mathit" | "mathsf" | "mathcal" | "mathfrak" | "mathscr"
            | "boldsymbol" | "bm" | "displaystyle" | "textstyle" | "boxed" | "overbrace"
            | "underbrace" | "limits" | "nolimits" | "nonumber" | "big" | "Big" | "bigg" | "Bigg"
            | "bigl" | "bigr" | "Bigl" | "Bigr" => {}
            "left" | "right" => {
                // `\left.` is a bracket that is not drawn.
                self.rest = self.rest.trim_start().strip_prefix('.').unwrap_or(self.rest);
            }
            "mathbb" => {
                let inner = self.argument();
                out.extend(inner.chars().map(|ch| match ch {
                    'N' => 'ℕ',
                    'Z' => 'ℤ',
                    'Q' => 'ℚ',
                    'R' => 'ℝ',
                    'C' => 'ℂ',
                    'P' => 'ℙ',
                    'E' => '𝔼',
                    other => other,
                }));
            }
            "hat" | "bar" | "overline" | "vec" | "dot" | "ddot" | "tilde" | "underline" => {
                let mark = match name {
                    "hat" => '\u{302}',
                    "vec" => '\u{20d7}',
                    "dot" => '\u{307}',
                    "ddot" => '\u{308}',
                    "tilde" => '\u{303}',
                    "underline" => '\u{332}',
                    _ => '\u{304}',
                };
                for ch in self.argument().chars() {
                    out.push(ch);
                    if !ch.is_whitespace() {
                        out.push(mark);
                    }
                }
            }
            "begin" => {
                if self.raw_group() == "array" {
                    self.raw_group();
                }
            }
            "end" => {
                self.raw_group();
            }
            "tag" => {
                let label = self.raw_group();
                out.push_str(&format!("  ({label})"));
            }
            "pmod" => {
                let modulus = self.argument();
                out.push_str(&format!(" (mod {modulus})"));
            }
            _ => match symbol(name) {
                // The space that ends a command is no space in the formula, but reads better.
                Some(symbol) => out.push_str(symbol),
                None => out.push_str(name),
            },
        }
    }
}

/// In brackets when it is more than one number or name.
fn grouped(text: &str) -> String {
    let text = text.trim();
    let single = text.chars().count() <= 1 || text.chars().all(char::is_alphanumeric);
    if single { text.to_owned() } else { format!("({text})") }
}

fn symbol(name: &str) -> Option<&'static str> {
    Some(match name {
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "epsilon" | "varepsilon" => "ε",
        "zeta" => "ζ",
        "eta" => "η",
        "theta" | "vartheta" => "θ",
        "iota" => "ι",
        "kappa" => "κ",
        "lambda" => "λ",
        "mu" => "μ",
        "nu" => "ν",
        "xi" => "ξ",
        "pi" => "π",
        "rho" => "ρ",
        "sigma" => "σ",
        "tau" => "τ",
        "upsilon" => "υ",
        "phi" | "varphi" => "φ",
        "chi" => "χ",
        "psi" => "ψ",
        "omega" => "ω",
        "Gamma" => "Γ",
        "Delta" => "Δ",
        "Theta" => "Θ",
        "Lambda" => "Λ",
        "Xi" => "Ξ",
        "Pi" => "Π",
        "Sigma" => "Σ",
        "Phi" => "Φ",
        "Psi" => "Ψ",
        "Omega" => "Ω",
        "times" => " × ",
        "cdot" => "·",
        "div" => " ÷ ",
        "pm" => " ± ",
        "mp" => " ∓ ",
        "ast" => "∗",
        "circ" => "∘",
        "oplus" => " ⊕ ",
        "otimes" => " ⊗ ",
        "leq" | "le" => " ≤ ",
        "geq" | "ge" => " ≥ ",
        "neq" | "ne" => " ≠ ",
        "ll" => " ≪ ",
        "gg" => " ≫ ",
        "approx" => " ≈ ",
        "equiv" => " ≡ ",
        "sim" => " ∼ ",
        "simeq" => " ≃ ",
        "cong" => " ≅ ",
        "propto" => " ∝ ",
        "to" | "rightarrow" | "longrightarrow" => " → ",
        "gets" | "leftarrow" => " ← ",
        "leftrightarrow" => " ↔ ",
        "Rightarrow" | "implies" => " ⇒ ",
        "Leftarrow" => " ⇐ ",
        "Leftrightarrow" | "iff" => " ⇔ ",
        "mapsto" => " ↦ ",
        "uparrow" => "↑",
        "downarrow" => "↓",
        "sum" => "∑",
        "prod" => "∏",
        "int" => "∫",
        "iint" => "∬",
        "oint" => "∮",
        "partial" => "∂",
        "nabla" => "∇",
        "infty" => "∞",
        "in" => " ∈ ",
        "notin" => " ∉ ",
        "ni" => " ∋ ",
        "subset" => " ⊂ ",
        "subseteq" => " ⊆ ",
        "supset" => " ⊃ ",
        "supseteq" => " ⊇ ",
        "cup" => " ∪ ",
        "cap" => " ∩ ",
        "setminus" => " ∖ ",
        "emptyset" | "varnothing" => "∅",
        "forall" => "∀",
        "exists" => "∃",
        "neg" | "lnot" => "¬",
        "land" | "wedge" => " ∧ ",
        "lor" | "vee" => " ∨ ",
        "perp" => " ⊥ ",
        "parallel" => " ∥ ",
        "mid" => " | ",
        "vert" | "lvert" | "rvert" => "|",
        "Vert" | "lVert" | "rVert" => "‖",
        "angle" => "∠",
        "degree" => "°",
        "prime" => "′",
        "langle" => "⟨",
        "rangle" => "⟩",
        "lfloor" => "⌊",
        "rfloor" => "⌋",
        "lceil" => "⌈",
        "rceil" => "⌉",
        "lbrace" => "{",
        "rbrace" => "}",
        "ldots" | "dots" | "cdots" => "…",
        "vdots" => "⋮",
        "ddots" => "⋱",
        "therefore" => "∴",
        "because" => "∵",
        "hbar" => "ℏ",
        "ell" => "ℓ",
        "Re" => "ℜ",
        "Im" => "ℑ",
        "aleph" => "ℵ",
        "quad" | "qquad" => "  ",
        "bmod" => " mod ",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::to_unicode;

    #[test]
    fn formulas_read_as_text() {
        for (latex, text) in [
            (r"E = mc^2", "E = mc²"),
            (r"x_{1,2} = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}", "x_(1,2) = (−b ± √(b² − 4ac))/2a"),
            (r"\sum_{i=0}^{n} i \leq \infty", "∑ᵢ₌₀ⁿ i ≤ ∞"),
            (r"\left( \text{a_b} \right)", "( a_b )"),
            (r"\begin{pmatrix} a & b \\ c & d \end{pmatrix}", "a b\nc d"),
            (r"x \in \mathbb{R}", "x ∈ ℝ"),
            (r"90^\circ \foo", "90° foo"),
            (r"\frac{1", "1/"),
            (r"a^", "a"),
        ] {
            assert_eq!(to_unicode(latex), text, "{latex}");
        }
    }
}
