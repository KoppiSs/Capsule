use std::collections::HashSet;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;
use url::Url;

const FEED_FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FEEDS: usize = 20;
const MAX_ITEMS_PER_FEED: usize = 25;
const MAX_TOTAL_ITEMS: usize = 60;
const MAX_SUMMARY_CHARS: usize = 220;
const MAX_FEED_BYTES: usize = 4 * 1024 * 1024;
const USER_AGENT: &str = "Capsule/1.2.0 (+https://github.com/capsule-widget)";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NewsItem {
    pub id: String,
    pub title: String,
    pub link: String,
    pub source: String,
    pub published_at: Option<String>,
    pub summary: String,
}

#[derive(Debug)]
struct ParsedNewsItem {
    item: NewsItem,
    published_ts_ms: Option<i64>,
}

fn is_http_url(raw: &str) -> bool {
    Url::parse(raw)
        .map(|u| matches!(u.scheme(), "http" | "https"))
        .unwrap_or(false)
}

fn fallback_source_from_url(raw_url: &str) -> String {
    Url::parse(raw_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string()))
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "Feed".to_string())
}

fn decode_html_entity(entity: &str) -> Option<String> {
    if let Some(hex) = entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X")) {
        let code = u32::from_str_radix(hex, 16).ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    if let Some(dec) = entity.strip_prefix('#') {
        let code = dec.parse::<u32>().ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    let decoded = match entity {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "lsquo" => "‘",
        "rsquo" => "’",
        "ldquo" => "“",
        "rdquo" => "”",
        _ => return None,
    };
    Some(decoded.to_string())
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.char_indices().peekable();

    while let Some((idx, ch)) = chars.next() {
        if ch == '&' {
            let rest = &input[idx + 1..];
            if let Some(semi_rel) = rest.find(';') {
                if semi_rel > 0 && semi_rel <= 12 {
                    let entity = &rest[..semi_rel];
                    if let Some(decoded) = decode_html_entity(entity) {
                        out.push_str(&decoded);
                        let end_idx = idx + 1 + semi_rel;
                        while let Some(&(next_idx, _)) = chars.peek() {
                            chars.next();
                            if next_idx >= end_idx {
                                break;
                            }
                        }
                        continue;
                    }
                }
            }
        }
        out.push(ch);
    }

    out
}

fn is_block_tag(tag_inner: &str) -> bool {
    let name = tag_inner
        .trim_start_matches('/')
        .split(|c: char| c.is_whitespace() || c == '/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        name.as_str(),
        "p" | "br"
            | "div"
            | "li"
            | "ul"
            | "ol"
            | "blockquote"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "tr"
            | "td"
            | "th"
            | "hr"
            | "section"
            | "article"
            | "header"
            | "footer"
            | "pre"
    )
}

pub fn strip_html_to_plain_text(input: &str) -> String {
    let mut no_tags = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let remaining_lower = input[i..].to_ascii_lowercase();
            if remaining_lower.starts_with("<script") {
                if let Some(close_pos) = remaining_lower.find("</script>") {
                    i += close_pos + "</script>".len();
                    no_tags.push(' ');
                    continue;
                }
            } else if remaining_lower.starts_with("<style") {
                if let Some(close_pos) = remaining_lower.find("</style>") {
                    i += close_pos + "</style>".len();
                    no_tags.push(' ');
                    continue;
                }
            }

            if let Some(close_rel) = input[i..].find('>') {
                let tag_inner = &input[i + 1..i + close_rel];
                if is_block_tag(tag_inner) {
                    no_tags.push(' ');
                }
                i += close_rel + 1;
                continue;
            }
        }

        if let Some(ch) = input[i..].chars().next() {
            no_tags.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    let decoded = decode_html_entities(&no_tags);
    let mut collapsed = String::with_capacity(decoded.len());
    let mut prev_space = true;

    for ch in decoded.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                collapsed.push(' ');
                prev_space = true;
            }
        } else {
            collapsed.push(ch);
            prev_space = false;
        }
    }

    collapsed.trim().to_string()
}

fn truncate_snippet(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut end_byte = 0;
    let mut last_space_byte = None;
    for (count, (byte_idx, ch)) in text.char_indices().enumerate() {
        if count >= max_chars {
            break;
        }
        if ch == ' ' {
            last_space_byte = Some(byte_idx);
        }
        end_byte = byte_idx + ch.len_utf8();
    }

    let cut = last_space_byte
        .filter(|&sp| sp > end_byte / 2)
        .unwrap_or(end_byte);
    let trimmed = text[..cut].trim_end_matches(|c: char| c.is_whitespace() || c == ',' || c == ';');
    format!("{trimmed}…")
}

fn parse_feed_bytes(feed_url: &str, bytes: &[u8]) -> Result<Vec<ParsedNewsItem>, String> {
    let feed = feed_rs::parser::parse(bytes)
        .map_err(|e| format!("Failed to parse feed {feed_url}: {e}"))?;

    let source = feed
        .title
        .as_ref()
        .map(|t| strip_html_to_plain_text(&t.content))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_source_from_url(feed_url));

    let mut items = Vec::new();
    for (idx, entry) in feed.entries.into_iter().take(MAX_ITEMS_PER_FEED).enumerate() {
        let title = entry
            .title
            .as_ref()
            .map(|t| strip_html_to_plain_text(&t.content))
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }

        let link = entry
            .links
            .iter()
            .find(|l| is_http_url(&l.href))
            .map(|l| l.href.clone())
            .or_else(|| {
                if is_http_url(&entry.id) {
                    Some(entry.id.clone())
                } else {
                    None
                }
            })
            .unwrap_or_default();

        let raw_summary = entry
            .summary
            .as_ref()
            .map(|s| s.content.as_str())
            .or_else(|| entry.content.as_ref().and_then(|c| c.body.as_deref()))
            .unwrap_or_default();
        let cleaned_summary = truncate_snippet(&strip_html_to_plain_text(raw_summary), MAX_SUMMARY_CHARS);

        let dt = entry.published.or(entry.updated);
        let published_ts_ms = dt.map(|d| d.timestamp_millis());
        let published_at = dt.map(|d| d.to_rfc3339());

        let id = if !entry.id.trim().is_empty() {
            entry.id.trim().to_string()
        } else if !link.is_empty() {
            link.clone()
        } else {
            format!("{feed_url}#{idx}")
        };

        items.push(ParsedNewsItem {
            item: NewsItem {
                id,
                title,
                link,
                source: source.clone(),
                published_at,
                summary: cleaned_summary,
            },
            published_ts_ms,
        });
    }

    Ok(items)
}

async fn fetch_single_feed(
    client: reqwest::Client,
    url: String,
) -> Result<Vec<ParsedNewsItem>, String> {
    let response = client
        .get(&url)
        .header(
            reqwest::header::ACCEPT,
            "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        )
        .send()
        .await
        .map_err(|e| format!("Failed to fetch {url}: {e}"))?;

    if !response.status().is_success() {
        return Err(format!("Feed {url} returned HTTP {}", response.status()));
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read {url}: {e}"))?;

    if bytes.len() > MAX_FEED_BYTES {
        return Err(format!("Feed {url} exceeded size limit"));
    }

    parse_feed_bytes(&url, &bytes)
}

#[tauri::command]
pub async fn fetch_news_feeds(urls: Vec<String>) -> Result<Vec<NewsItem>, String> {
    let mut normalized_urls = Vec::new();
    let mut seen_urls = HashSet::new();

    for raw in urls {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !is_http_url(trimmed) {
            continue;
        }
        if seen_urls.insert(trimmed.to_string()) {
            normalized_urls.push(trimmed.to_string());
            if normalized_urls.len() >= MAX_FEEDS {
                break;
            }
        }
    }

    if normalized_urls.is_empty() {
        return Ok(Vec::new());
    }

    let client = reqwest::Client::builder()
        .timeout(FEED_FETCH_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

    let mut join_set = JoinSet::new();
    for url in normalized_urls {
        let client_clone = client.clone();
        join_set.spawn(async move { fetch_single_feed(client_clone, url).await });
    }

    let mut all_parsed = Vec::new();
    let mut succeeded = 0usize;
    let mut first_error: Option<String> = None;

    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok(mut items)) => {
                succeeded += 1;
                all_parsed.append(&mut items);
            }
            Ok(Err(err)) => {
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(format!("Feed task panicked: {err}"));
                }
            }
        }
    }

    if succeeded == 0 {
        if let Some(err) = first_error {
            return Err(err);
        }
    }

    all_parsed.sort_by(|a, b| b.published_ts_ms.cmp(&a.published_ts_ms));

    let mut deduped = Vec::with_capacity(all_parsed.len().min(MAX_TOTAL_ITEMS));
    let mut seen_keys = HashSet::new();
    for parsed in all_parsed {
        let dedup_key = if !parsed.item.link.is_empty() {
            parsed.item.link.clone()
        } else {
            parsed.item.id.clone()
        };
        if seen_keys.insert(dedup_key) {
            deduped.push(parsed.item);
            if deduped.len() >= MAX_TOTAL_ITEMS {
                break;
            }
        }
    }

    Ok(deduped)
}

#[cfg(test)]
mod tests {
    use super::{parse_feed_bytes, strip_html_to_plain_text};

    #[test]
    fn strips_html_tags_scripts_and_decodes_entities() {
        let html = "<p>Hello &amp; <b>world</b>!<script>alert('x')</script> &mdash; &#x2605;</p>";
        assert_eq!(strip_html_to_plain_text(html), "Hello & world! — ★");
    }

    #[test]
    fn parses_rss_entries_and_strips_summary_html() {
        let rss = r#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0">
          <channel>
            <title>Test Tech Feed</title>
            <item>
              <guid>item-old</guid>
              <title>Older Headline</title>
              <link>https://example.com/old</link>
              <pubDate>Mon, 01 Dec 2025 10:00:00 GMT</pubDate>
              <description><![CDATA[<p>Summary &amp; <em>details</em>.</p>]]></description>
            </item>
            <item>
              <guid>item-new</guid>
              <title>Newer Headline</title>
              <link>https://example.com/new</link>
              <pubDate>Tue, 02 Dec 2025 12:00:00 GMT</pubDate>
              <description>Clean snippet</description>
            </item>
          </channel>
        </rss>"#;

        let mut parsed =
            parse_feed_bytes("https://example.com/rss.xml", rss.as_bytes()).expect("rss parses");
        parsed.sort_by(|a, b| b.published_ts_ms.cmp(&a.published_ts_ms));

        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].item.title, "Newer Headline");
        assert_eq!(parsed[0].item.source, "Test Tech Feed");
        assert_eq!(parsed[1].item.title, "Older Headline");
        assert_eq!(parsed[1].item.summary, "Summary & details.");
    }
}
