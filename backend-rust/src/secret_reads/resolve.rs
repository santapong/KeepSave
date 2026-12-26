//! KeepSave reference expansion in Go's four passes, after audited reads.
use super::{ApiError, Secret};
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};
use zeroize::{Zeroize, Zeroizing};

const MAX_DEPTH: usize = 16;
// Protect the local process when a short, highly repetitive input expands
// exponentially. These limits cover temporary expansion work, not raw reads.
const MAX_EXPANSION_WORK: usize = 64 << 20;
const MAX_SUBSTITUTIONS: usize = 1 << 20;

static PATTERNS: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [
        r"\$\{([A-Z_][A-Z0-9_]*)\}",
        r"\$([A-Z_][A-Z0-9_]*)",
        r"\{\{([A-Z_][A-Z0-9_]*)\}\}",
        r"%([A-Z_][A-Z0-9_]*)%",
    ]
    .map(|pattern| Regex::new(pattern).expect("fixed reference syntax"))
});

struct Budget {
    bytes: usize,
    substitutions: usize,
}
impl Budget {
    fn push(&mut self, out: &mut String, s: &str) -> Result<(), ApiError> {
        self.bytes = self
            .bytes
            .checked_sub(s.len())
            .ok_or(ApiError::InvalidInput)?;
        out.push_str(s);
        Ok(())
    }
}

pub(super) fn resolve(secrets: &mut [Secret]) -> Result<(), ApiError> {
    let raw: HashMap<&str, &str> = secrets
        .iter()
        .map(|s| (s.key.as_str(), s.value.as_str()))
        .collect();
    let values = resolve_all(&raw)?;
    for secret in secrets {
        if let Some(value) = values.get(secret.key.as_str()) {
            secret.value.zeroize();
            secret.value.push_str(value);
        }
    }
    Ok(())
}

fn resolve_all(raw: &HashMap<&str, &str>) -> Result<HashMap<String, Zeroizing<String>>, ApiError> {
    // Do not interpret a reference as permission to read another key.
    for value in raw.values() {
        for pattern in PATTERNS.iter() {
            if pattern
                .captures_iter(value)
                .any(|c| !raw.contains_key(&c[1]))
            {
                return Err(ApiError::Forbidden);
            }
        }
    }
    let mut budget = Budget {
        bytes: MAX_EXPANSION_WORK,
        substitutions: MAX_SUBSTITUTIONS,
    };
    let mut values = HashMap::with_capacity(raw.len());
    for (&key, &value) in raw {
        let mut stack = vec![key];
        let expanded = expand(value, raw, &mut stack, &mut budget)?;
        values.insert(key.to_owned(), expanded);
    }
    Ok(values)
}

fn expand<'a>(
    raw_value: &str,
    raw: &HashMap<&'a str, &str>,
    stack: &mut Vec<&'a str>,
    budget: &mut Budget,
) -> Result<Zeroizing<String>, ApiError> {
    let mut value = Zeroizing::new(String::new());
    budget.push(&mut value, raw_value)?;
    if stack.len() > MAX_DEPTH {
        return Ok(value);
    }
    for pattern in PATTERNS.iter() {
        let mut out = Zeroizing::new(String::new());
        let mut cursor = 0;
        for parts in pattern.captures_iter(&value) {
            budget.substitutions = budget
                .substitutions
                .checked_sub(1)
                .ok_or(ApiError::InvalidInput)?;
            let whole = parts.get(0).expect("complete reference");
            budget.push(&mut out, &value[cursor..whole.start()])?;
            if let Some((&key, &inner)) = raw.get_key_value(&parts[1])
                && !stack.contains(&key)
            {
                stack.push(key);
                let expanded = expand(inner, raw, stack, budget)?;
                stack.pop();
                budget.push(&mut out, &expanded)?;
            } else {
                budget.push(&mut out, whole.as_str())?;
            }
            cursor = whole.end();
        }
        if cursor > 0 {
            budget.push(&mut out, &value[cursor..])?;
            value = out;
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chained_references_keep_cycles_literal() {
        let raw = HashMap::from([
            ("A", "$B"),
            ("B", "$A"),
            ("NAME", "test"),
            ("C", "{{NAME}}/%NAME%"),
        ]);
        let result = resolve_all(&raw).ok().unwrap();
        assert!(result["A"].as_str() == "$A");
        assert!(result["C"].as_str() == "test/test");
        assert!(matches!(
            resolve_all(&HashMap::from([("A", "$OTHER")])),
            Err(ApiError::Forbidden)
        ));
    }

    #[test]
    fn bounded_expansion_refuses_excess_work() {
        let mut budget = Budget {
            bytes: 14,
            substitutions: 10,
        };
        let values = HashMap::from([("A", "example")]);
        assert!(matches!(
            expand("$A$A", &values, &mut vec!["B"], &mut budget),
            Err(ApiError::InvalidInput)
        ));
    }
}
