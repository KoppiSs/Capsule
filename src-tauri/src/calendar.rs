use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use url::Url;

use crate::google_auth;

const GOOGLE_CALENDAR_LIST_URL: &str =
    "https://www.googleapis.com/calendar/v3/users/me/calendarList";
const UPCOMING_WINDOW_SECS: u64 = 24 * 60 * 60;
const ICS_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_UPCOMING_EVENTS: usize = 10;
const MAX_RANGE_EVENTS: usize = 250;
const DEFAULT_CALENDAR_COLOR: &str = "#38bdf8";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleCalendarInfo {
    pub id: String,
    pub summary: String,
    pub background_color: String,
    pub primary: bool,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IcsFeedInput {
    pub name: String,
    pub url: String,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalendarEvent {
    pub id: String,
    pub summary: String,
    pub start_time: String,
    pub end_time: String,
    pub is_all_day: bool,
    pub location: Option<String>,
    pub html_link: Option<String>,
    pub calendar_name: Option<String>,
    pub calendar_color: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleCalendarListResponse {
    #[serde(default)]
    items: Vec<GoogleCalendarListItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleCalendarListItem {
    id: Option<String>,
    summary: Option<String>,
    summary_override: Option<String>,
    background_color: Option<String>,
    #[serde(default)]
    primary: bool,
    #[serde(default)]
    selected: bool,
}

#[derive(Debug, Deserialize)]
struct GoogleEventsResponse {
    summary: Option<String>,
    #[serde(default)]
    items: Vec<GoogleEventItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleEventItem {
    id: Option<String>,
    summary: Option<String>,
    start: Option<GoogleEventDateTime>,
    end: Option<GoogleEventDateTime>,
    location: Option<String>,
    html_link: Option<String>,
    status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleEventDateTime {
    date_time: Option<String>,
    date: Option<String>,
}

fn percent_encode_path_segment(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(*byte, b'-' | b'.' | b'_' | b'~');
        if is_unreserved {
            encoded.push(*byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn format_unix_utc_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm for UTC date formatting.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

async fn fetch_google_calendar_list_with_client(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<Vec<GoogleCalendarInfo>, String> {
    let response = client
        .get(GOOGLE_CALENDAR_LIST_URL)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to reach Google Calendar list API: {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Google Calendar list API returned HTTP {status}: {body}"
        ));
    }

    let payload: GoogleCalendarListResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse Google Calendar list response: {e}"))?;

    let mut calendars: Vec<GoogleCalendarInfo> = payload
        .items
        .into_iter()
        .filter_map(|item| {
            let id = item.id?.trim().to_string();
            if id.is_empty() {
                return None;
            }
            let summary = item
                .summary_override
                .or(item.summary)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| id.clone());
            let background_color = item
                .background_color
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .unwrap_or_else(|| DEFAULT_CALENDAR_COLOR.to_string());

            Some(GoogleCalendarInfo {
                id,
                summary,
                background_color,
                primary: item.primary,
                selected: item.selected,
            })
        })
        .collect();

    calendars.sort_by(|a, b| {
        b.primary
            .cmp(&a.primary)
            .then_with(|| b.selected.cmp(&a.selected))
            .then_with(|| a.summary.to_lowercase().cmp(&b.summary.to_lowercase()))
    });

    Ok(calendars)
}

#[tauri::command]
pub async fn fetch_google_calendars(app: AppHandle) -> Result<Vec<GoogleCalendarInfo>, String> {
    let access_token = google_auth::get_valid_access_token(&app).await?;
    let client = reqwest::Client::new();
    fetch_google_calendar_list_with_client(&client, &access_token).await
}

async fn fetch_single_google_calendar_events(
    client: reqwest::Client,
    access_token: String,
    calendar_id: String,
    meta: Option<GoogleCalendarInfo>,
    resolved_min: String,
    resolved_max: String,
    max_results: &'static str,
) -> Result<Vec<CalendarEvent>, (u16, String)> {
    let encoded_id = percent_encode_path_segment(&calendar_id);
    let url = format!("https://www.googleapis.com/calendar/v3/calendars/{encoded_id}/events");

    let response = client
        .get(&url)
        .bearer_auth(&access_token)
        .query(&[
            ("timeMin", resolved_min.as_str()),
            ("timeMax", resolved_max.as_str()),
            ("singleEvents", "true"),
            ("orderBy", "startTime"),
            ("maxResults", max_results),
        ])
        .send()
        .await
        .map_err(|e| (0, format!("Failed to reach Google Calendar API: {e}")))?;

    if !response.status().is_success() {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        return Err((
            status,
            format!("Google Calendar API returned HTTP {status} for {calendar_id}: {body}"),
        ));
    }

    let payload: GoogleEventsResponse = response
        .json()
        .await
        .map_err(|e| (0, format!("Failed to parse Google Calendar response: {e}")))?;

    let calendar_name = meta
        .as_ref()
        .map(|m| m.summary.clone())
        .or_else(|| {
            payload
                .summary
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
    let calendar_color = meta.map(|m| m.background_color);

    let mut events = Vec::with_capacity(payload.items.len());
    for (idx, item) in payload.items.into_iter().enumerate() {
        if item.status.as_deref() == Some("cancelled") {
            continue;
        }

        let start = match item.start {
            Some(s) => s,
            None => continue,
        };

        let is_all_day = start.date_time.is_none() && start.date.is_some();
        let start_time = match start.date_time.or(start.date) {
            Some(t) => t,
            None => continue,
        };

        let end_time = item
            .end
            .and_then(|e| e.date_time.or(e.date))
            .unwrap_or_else(|| start_time.clone());

        let summary = item
            .summary
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "(No title)".to_string());

        let location = item
            .location
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let html_link = item
            .html_link
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let id = item
            .id
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("event-{calendar_id}-{idx}-{start_time}"));

        events.push(CalendarEvent {
            id,
            summary,
            start_time,
            end_time,
            is_all_day,
            location,
            html_link,
            calendar_name: calendar_name.clone(),
            calendar_color: calendar_color.clone(),
        });
    }

    Ok(events)
}

#[tauri::command]
pub async fn fetch_upcoming_events(
    app: AppHandle,
    calendar_ids: Vec<String>,
    time_min: Option<String>,
    time_max: Option<String>,
) -> Result<Vec<CalendarEvent>, String> {
    let access_token = google_auth::get_valid_access_token(&app).await?;

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|e| format!("System clock error: {e}"))?;

    let has_custom_range = time_min.is_some() || time_max.is_some();
    let resolved_min = time_min
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format_unix_utc_iso8601(now_secs));
    let resolved_max = time_max
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format_unix_utc_iso8601(now_secs.saturating_add(UPCOMING_WINDOW_SECS)));
    let max_results = if has_custom_range { "250" } else { "10" };

    let mut target_ids: Vec<String> = calendar_ids
        .into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    if target_ids.is_empty() {
        target_ids.push("primary".to_string());
    }

    let client = reqwest::Client::new();
    let mut meta_by_id: HashMap<String, GoogleCalendarInfo> = HashMap::new();
    if let Ok(calendars) = fetch_google_calendar_list_with_client(&client, &access_token).await {
        for cal in calendars {
            if cal.primary {
                meta_by_id.insert("primary".to_string(), cal.clone());
            }
            meta_by_id.insert(cal.id.clone(), cal);
        }
    }

    let mut handles = Vec::with_capacity(target_ids.len());
    for cal_id in target_ids {
        let meta = meta_by_id.get(&cal_id).cloned();
        let client_clone = client.clone();
        let token_clone = access_token.clone();
        let min_clone = resolved_min.clone();
        let max_clone = resolved_max.clone();

        handles.push(tokio::spawn(async move {
            fetch_single_google_calendar_events(
                client_clone,
                token_clone,
                cal_id,
                meta,
                min_clone,
                max_clone,
                max_results,
            )
            .await
        }));
    }

    let mut merged: Vec<CalendarEvent> = Vec::new();
    let mut first_error: Option<String> = None;
    let mut any_succeeded = false;

    for handle in handles {
        match handle.await {
            Ok(Ok(mut evts)) => {
                any_succeeded = true;
                merged.append(&mut evts);
            }
            Ok(Err((401, msg))) => return Err(msg),
            Ok(Err((_, msg))) => {
                if first_error.is_none() {
                    first_error = Some(msg);
                }
            }
            Err(e) => {
                if first_error.is_none() {
                    first_error = Some(format!("Calendar fetch task failed: {e}"));
                }
            }
        }
    }

    if !any_succeeded {
        if let Some(err) = first_error {
            return Err(err);
        }
    }

    merged.sort_by(|a, b| a.start_time.cmp(&b.start_time));
    Ok(merged)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    // Howard Hinnant's civil-to-days algorithm matching format_unix_utc_iso8601.
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

#[derive(Debug, Clone)]
struct ParsedIcsDateTime {
    formatted: String,
    is_all_day: bool,
    epoch_secs: Option<i64>,
    is_utc: bool,
}

fn parse_ics_datetime(raw_value: &str, tzid: Option<&str>, is_value_date: bool) -> Option<ParsedIcsDateTime> {
    let val = raw_value.trim();

    // All-day date: YYYYMMDD (or YYYY-MM-DD)
    if is_value_date || (val.len() == 8 && val.chars().all(|c| c.is_ascii_digit())) {
        let digits: String = val.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() != 8 {
            return None;
        }
        let year: i64 = digits[0..4].parse().ok()?;
        let month: u32 = digits[4..6].parse().ok()?;
        let day: u32 = digits[6..8].parse().ok()?;
        if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
            return None;
        }
        let epoch_secs = days_from_civil(year, month, day) * 86_400;
        return Some(ParsedIcsDateTime {
            formatted: format!("{year:04}-{month:02}-{day:02}"),
            is_all_day: true,
            epoch_secs: Some(epoch_secs),
            is_utc: false,
        });
    }

    // Datetime: YYYYMMDDTHHMMSS[Z]
    let (core, has_z) = match val.strip_suffix('Z') {
        Some(stripped) => (stripped, true),
        None => (val, false),
    };
    let (date_part, time_part) = core.split_once('T')?;
    if date_part.len() != 8 || time_part.len() < 6 {
        return None;
    }

    let year: i64 = date_part[0..4].parse().ok()?;
    let month: u32 = date_part[4..6].parse().ok()?;
    let day: u32 = date_part[6..8].parse().ok()?;
    let hour: u64 = time_part[0..2].parse().ok()?;
    let minute: u64 = time_part[2..4].parse().ok()?;
    let second: u64 = time_part[4..6].parse().ok()?;

    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let tz_is_utc = has_z
        || matches!(
            tzid.map(|t| t.trim().to_ascii_uppercase()).as_deref(),
            Some("UTC" | "ETC/UTC" | "GMT" | "ETC/GMT")
        );

    let epoch_secs = days_from_civil(year, month, day) * 86_400
        + (hour as i64) * 3_600
        + (minute as i64) * 60
        + (second as i64);

    let suffix = if tz_is_utc { "Z" } else { "" };
    Some(ParsedIcsDateTime {
        formatted: format!(
            "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}{suffix}"
        ),
        is_all_day: false,
        epoch_secs: Some(epoch_secs),
        is_utc: tz_is_utc,
    })
}

fn unfold_ics_lines(raw: &str) -> Vec<String> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = Vec::new();
    for line in normalized.split('\n') {
        if let Some(rest) = line.strip_prefix(' ').or_else(|| line.strip_prefix('\t')) {
            if let Some(prev) = lines.last_mut() {
                prev.push_str(rest);
                continue;
            }
        }
        lines.push(line.to_string());
    }
    lines
}

fn unescape_ics_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n' | 'N') => out.push(' '),
                Some(',') => out.push(','),
                Some(';') => out.push(';'),
                Some('\\') => out.push('\\'),
                Some(other) => out.push(other),
                None => break,
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[derive(Default)]
struct RawVEvent {
    uid: Option<String>,
    summary: Option<String>,
    location: Option<String>,
    url: Option<String>,
    status: Option<String>,
    dtstart: Option<ParsedIcsDateTime>,
    dtend: Option<ParsedIcsDateTime>,
}

fn parse_ics_property(line: &str) -> Option<(String, Option<String>, bool, &str)> {
    let (left, value) = line.split_once(':')?;
    let mut parts = left.split(';');
    let name = parts.next()?.trim().to_ascii_uppercase();
    let mut tzid: Option<String> = None;
    let mut is_value_date = false;

    for param in parts {
        if let Some((k, v)) = param.split_once('=') {
            let key = k.trim().to_ascii_uppercase();
            let val = v.trim().trim_matches('"');
            if key == "TZID" {
                tzid = Some(val.to_string());
            } else if key == "VALUE" && val.eq_ignore_ascii_case("DATE") {
                is_value_date = true;
            }
        }
    }

    Some((name, tzid, is_value_date, value))
}

fn parse_iso_utc_secs(iso: &str) -> Option<i64> {
    let trimmed = iso.trim();
    let core = trimmed.strip_suffix('Z')?;
    let (date_part, time_part_raw) = core.split_once('T')?;
    let time_part = time_part_raw.split('.').next()?;
    let mut date_nums = date_part.split('-');
    let year: i64 = date_nums.next()?.parse().ok()?;
    let month: u32 = date_nums.next()?.parse().ok()?;
    let day: u32 = date_nums.next()?.parse().ok()?;
    let mut time_nums = time_part.split(':');
    let hour: i64 = time_nums.next()?.parse().ok()?;
    let minute: i64 = time_nums.next()?.parse().ok()?;
    let second: i64 = time_nums.next()?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second)
}

fn parse_ics_events(
    raw_ics: &str,
    now_secs: i64,
    custom_range: Option<(i64, i64)>,
    calendar_name: Option<&str>,
    calendar_color: Option<&str>,
) -> Vec<(i64, CalendarEvent)> {
    let lines = unfold_ics_lines(raw_ics);
    let today_start_utc = (now_secs.div_euclid(86_400)) * 86_400;
    let default_window_end_utc = now_secs + UPCOMING_WINDOW_SECS as i64;
    let limit = if custom_range.is_some() {
        MAX_RANGE_EVENTS
    } else {
        MAX_UPCOMING_EVENTS
    };

    let mut in_vevent = false;
    let mut subcomponent_depth: usize = 0;
    let mut current = RawVEvent::default();
    let mut collected: Vec<(i64, CalendarEvent)> = Vec::new();

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if trimmed.eq_ignore_ascii_case("BEGIN:VEVENT") {
            in_vevent = true;
            subcomponent_depth = 0;
            current = RawVEvent::default();
            continue;
        }

        if trimmed.eq_ignore_ascii_case("END:VEVENT") {
            if in_vevent {
                in_vevent = false;
                if current
                    .status
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("CANCELLED"))
                {
                    continue;
                }

                let Some(start) = current.dtstart.take() else {
                    continue;
                };
                let end = current.dtend.take().unwrap_or_else(|| start.clone());

                let Some(start_epoch) = start.epoch_secs else {
                    continue;
                };
                let end_epoch = end.epoch_secs.unwrap_or(start_epoch);

                let effective_end = if start.is_all_day {
                    if end_epoch > start_epoch {
                        end_epoch
                    } else {
                        start_epoch + 86_400
                    }
                } else {
                    end_epoch.max(start_epoch)
                };

                let is_relevant = match custom_range {
                    Some((range_start, range_end)) => {
                        let slack = if start.is_all_day || !start.is_utc {
                            14 * 3_600
                        } else {
                            0
                        };
                        effective_end > range_start - slack && start_epoch <= range_end + slack
                    }
                    None => {
                        if start.is_all_day || !start.is_utc {
                            effective_end > today_start_utc - 14 * 3_600
                                && start_epoch <= default_window_end_utc + 14 * 3_600
                        } else {
                            effective_end > now_secs && start_epoch <= default_window_end_utc
                        }
                    }
                };

                if !is_relevant {
                    continue;
                }

                let summary = current
                    .summary
                    .take()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "(No title)".to_string());

                let location = current
                    .location
                    .take()
                    .map(|l| l.trim().to_string())
                    .filter(|l| !l.is_empty());

                let html_link = current
                    .url
                    .take()
                    .map(|u| u.trim().to_string())
                    .filter(|u| !u.is_empty());

                let id = current
                    .uid
                    .take()
                    .map(|u| u.trim().to_string())
                    .filter(|u| !u.is_empty())
                    .unwrap_or_else(|| format!("ics-{idx}-{}", start.formatted));

                collected.push((
                    start_epoch,
                    CalendarEvent {
                        id,
                        summary,
                        start_time: start.formatted,
                        end_time: end.formatted,
                        is_all_day: start.is_all_day,
                        location,
                        html_link,
                        calendar_name: calendar_name.map(str::to_string),
                        calendar_color: calendar_color.map(str::to_string),
                    },
                ));
            }
            continue;
        }

        if !in_vevent {
            continue;
        }

        if trimmed.to_ascii_uppercase().starts_with("BEGIN:") {
            subcomponent_depth += 1;
            continue;
        }
        if trimmed.to_ascii_uppercase().starts_with("END:") {
            subcomponent_depth = subcomponent_depth.saturating_sub(1);
            continue;
        }
        if subcomponent_depth > 0 {
            continue;
        }

        let Some((name, tzid, is_value_date, value)) = parse_ics_property(line) else {
            continue;
        };

        match name.as_str() {
            "UID" => current.uid = Some(value.to_string()),
            "SUMMARY" => current.summary = Some(unescape_ics_text(value)),
            "LOCATION" => current.location = Some(unescape_ics_text(value)),
            "URL" => current.url = Some(value.trim().to_string()),
            "STATUS" => current.status = Some(value.trim().to_string()),
            "DTSTART" => {
                current.dtstart = parse_ics_datetime(value, tzid.as_deref(), is_value_date);
            }
            "DTEND" => {
                current.dtend = parse_ics_datetime(value, tzid.as_deref(), is_value_date);
            }
            _ => {}
        }
    }

    collected.sort_by(|(a_epoch, a_evt), (b_epoch, b_evt)| {
        a_epoch
            .cmp(b_epoch)
            .then_with(|| a_evt.start_time.cmp(&b_evt.start_time))
    });
    collected.truncate(limit);
    collected
}

async fn fetch_single_ics_feed(
    client: reqwest::Client,
    feed: IcsFeedInput,
    now_secs: i64,
    custom_range: Option<(i64, i64)>,
) -> Result<Vec<(i64, CalendarEvent)>, String> {
    let trimmed = feed.url.trim();
    if trimmed.is_empty() {
        return Err("Calendar .ics URL must not be empty".to_string());
    }

    let normalized_url = if let Some(rest) = trimmed.strip_prefix("webcal://") {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    };

    let parsed = Url::parse(&normalized_url)
        .map_err(|e| format!("Invalid .ics calendar URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("Calendar .ics URL must use https://".to_string());
    }

    let response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch .ics feed ({}): {e}", feed.name))?;

    if !response.status().is_success() {
        return Err(format!(
            "Calendar .ics feed ({}) returned HTTP {}",
            feed.name,
            response.status()
        ));
    }

    let body = response
        .text()
        .await
        .map_err(|e| format!("Failed to read .ics feed body ({}): {e}", feed.name))?;

    let trimmed_name = feed.name.trim();
    let calendar_name = if trimmed_name.is_empty() {
        None
    } else {
        Some(trimmed_name)
    };
    let calendar_color = feed
        .color
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty());

    Ok(parse_ics_events(
        &body,
        now_secs,
        custom_range,
        calendar_name,
        calendar_color,
    ))
}

#[tauri::command]
pub async fn fetch_ics_events(
    feeds: Vec<IcsFeedInput>,
    range_start: Option<String>,
    range_end: Option<String>,
) -> Result<Vec<CalendarEvent>, String> {
    if feeds.is_empty() {
        return Ok(Vec::new());
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .map_err(|e| format!("System clock error: {e}"))?;

    let custom_range = match (range_start.as_deref(), range_end.as_deref()) {
        (Some(start_str), Some(end_str)) => {
            let start_secs = parse_iso_utc_secs(start_str)
                .ok_or_else(|| "Invalid range_start timestamp".to_string())?;
            let end_secs = parse_iso_utc_secs(end_str)
                .ok_or_else(|| "Invalid range_end timestamp".to_string())?;
            Some((start_secs, end_secs))
        }
        _ => None,
    };

    let client = reqwest::Client::builder()
        .timeout(ICS_FETCH_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

    let mut handles = Vec::with_capacity(feeds.len());
    for feed in feeds {
        let client_clone = client.clone();
        handles.push(tokio::spawn(async move {
            fetch_single_ics_feed(client_clone, feed, now_secs, custom_range).await
        }));
    }

    let mut merged: Vec<(i64, CalendarEvent)> = Vec::new();
    let mut first_error: Option<String> = None;
    let mut any_succeeded = false;

    for handle in handles {
        match handle.await {
            Ok(Ok(mut evts)) => {
                any_succeeded = true;
                merged.append(&mut evts);
            }
            Ok(Err(msg)) => {
                if first_error.is_none() {
                    first_error = Some(msg);
                }
            }
            Err(e) => {
                if first_error.is_none() {
                    first_error = Some(format!("Calendar .ics fetch task failed: {e}"));
                }
            }
        }
    }

    if !any_succeeded {
        if let Some(err) = first_error {
            return Err(err);
        }
    }

    merged.sort_by(|(a_epoch, a_evt), (b_epoch, b_evt)| {
        a_epoch
            .cmp(b_epoch)
            .then_with(|| a_evt.start_time.cmp(&b_evt.start_time))
    });

    Ok(merged.into_iter().map(|(_, event)| event).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_special_calendar_id_characters() {
        let encoded = percent_encode_path_segment("en.usa#holiday@group.v.calendar.google.com");
        assert_eq!(
            encoded,
            "en.usa%23holiday%40group.v.calendar.google.com"
        );
    }

    #[test]
    fn parses_folded_lines_and_mixed_event_formats() {
        let now_secs = days_from_civil(2026, 12, 5) * 86_400 + 10 * 3_600; // 2026-12-05T10:00:00Z
        let ics = concat!(
            "BEGIN:VCALENDAR\r\n",
            "VERSION:2.0\r\n",
            "BEGIN:VEVENT\r\n",
            "UID:evt-late\r\n",
            "DTSTART:20261205T160000Z\r\n",
            "DTEND:20261205T170000Z\r\n",
            "SUMMARY:Design \r\n",
            " Review\\, Q4\r\n",
            "LOCATION:Room 4B\r\n",
            "BEGIN:VALARM\r\n",
            "ACTION:DISPLAY\r\n",
            "SUMMARY:Alarm should not override\r\n",
            "END:VALARM\r\n",
            "END:VEVENT\r\n",
            "BEGIN:VEVENT\r\n",
            "UID:evt-allday\r\n",
            "DTSTART;VALUE=DATE:20261205\r\n",
            "DTEND;VALUE=DATE:20261206\r\n",
            "SUMMARY:Company Offsite\r\n",
            "END:VEVENT\r\n",
            "BEGIN:VEVENT\r\n",
            "UID:evt-tzid\r\n",
            "DTSTART;TZID=Europe/Helsinki:20261205T140000\r\n",
            "DTEND;TZID=Europe/Helsinki:20261205T143000\r\n",
            "SUMMARY:Dev Sync\r\n",
            "END:VEVENT\r\n",
            "BEGIN:VEVENT\r\n",
            "UID:evt-past\r\n",
            "DTSTART:20261205T080000Z\r\n",
            "DTEND:20261205T090000Z\r\n",
            "SUMMARY:Already Ended\r\n",
            "END:VEVENT\r\n",
            "END:VCALENDAR\r\n"
        );

        let events = parse_ics_events(ics, now_secs, None, Some("Work"), Some("#10b981"));
        assert_eq!(events.len(), 3);

        assert_eq!(events[0].1.id, "evt-allday");
        assert!(events[0].1.is_all_day);
        assert_eq!(events[0].1.start_time, "2026-12-05");
        assert_eq!(events[0].1.end_time, "2026-12-06");
        assert_eq!(events[0].1.calendar_name.as_deref(), Some("Work"));
        assert_eq!(events[0].1.calendar_color.as_deref(), Some("#10b981"));

        assert_eq!(events[1].1.id, "evt-tzid");
        assert!(!events[1].1.is_all_day);
        assert_eq!(events[1].1.start_time, "2026-12-05T14:00:00");

        assert_eq!(events[2].1.id, "evt-late");
        assert_eq!(events[2].1.summary, "Design Review, Q4");
        assert_eq!(events[2].1.location.as_deref(), Some("Room 4B"));
        assert_eq!(events[2].1.start_time, "2026-12-05T16:00:00Z");

        let month_range = (
            days_from_civil(2026, 12, 1) * 86_400,
            days_from_civil(2027, 1, 1) * 86_400,
        );
        let month_events = parse_ics_events(ics, now_secs, Some(month_range), None, None);
        assert_eq!(month_events.len(), 4);
        assert_eq!(month_events[1].1.id, "evt-past");
    }
}
