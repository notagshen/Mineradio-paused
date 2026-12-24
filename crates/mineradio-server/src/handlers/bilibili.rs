//! B 站（哔哩哔哩）音源：搜索、取流、歌词。
//!
//! fork 新增能力（非上游功能）：只访问 B 站公开 Web 接口，不保存任何登录 cookie。
//! 音频 CDN（bilivideo / hdslb）要求 `Referer: https://www.bilibili.com/`，由
//! `audio_proxy` 的 Referer 白名单与封面代理统一补齐。

use super::common::*;
use crate::api::send_json;
use crate::AppState;
use axum::http::StatusCode;
use axum::response::Response;
use mineradio_http::ua::DESKTOP_CHROME_UA;
use mineradio_http::HttpClient;
use mineradio_http::Request as HttpRequest;
use serde_json::json;
use serde_json::Map;
use serde_json::Value;

const BILI_SEARCH_REFERER: &str = "https://search.bilibili.com/";
const BILI_REFERER: &str = "https://www.bilibili.com/";
const BILI_TIMEOUT_MS: u64 = 9_000;

/// 一条 dash 音轨：流地址、码率、MIME、编码。
type BiliAudioStream = (String, f64, String, String);

async fn fetch_bili_json(
    client: &HttpClient,
    url: &str,
    referer: &str,
    cookie: Option<&str>,
) -> Option<Value> {
    let mut request = HttpRequest::get()
        .timeout(std::time::Duration::from_millis(BILI_TIMEOUT_MS))
        .header("User-Agent", DESKTOP_CHROME_UA)
        .header("Referer", referer);
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    client.request_json(url, &request).await.ok()
}

fn bili_error(message: &str) -> Response {
    send_json(
        json!({
            "provider": "bilibili",
            "source": "bilibili",
            "playable": false,
            "error": message,
            "message": message,
        }),
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

/// 生成 `buvid3` 形状的匿名指纹：四段 8 位十六进制 + `infoc` 后缀。
fn random_buvid() -> String {
    let mut bytes = [0u8; 16];
    fill_random(&mut bytes);
    let mut out = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if index > 0 && index % 4 == 0 {
            out.push('-');
        }
        out.push_str(&format!("{byte:02X}"));
    }
    out.push_str("infoc");
    out
}

/// `/api/bilibili/search`：搜索 B 站视频，把视频当作单曲返回。
fn strip_bvid(raw: &str) -> String {
    let bytes = raw.trim().as_bytes();
    let mut index = 0;
    while index + 12 <= bytes.len() {
        if bytes[index] == b'B'
            && bytes[index + 1] == b'V'
            && bytes[index + 2..index + 12]
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric())
        {
            return String::from_utf8_lossy(&bytes[index..index + 12]).to_string();
        }
        index += 1;
    }
    String::new()
}

fn strip_html(raw: &str) -> String {
    let mut stripped = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        if ch == '<' {
            in_tag = true;
        } else if ch == '>' {
            in_tag = false;
        } else if !in_tag {
            stripped.push(ch);
        }
    }
    stripped
}

fn clean_text(raw: &str) -> String {
    let decoded = strip_html(raw)
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&#X27;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&");
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_cover(raw: &str) -> String {
    let cover = raw.trim();
    if cover.is_empty() {
        return String::new();
    }
    if let Some(rest) = cover.strip_prefix("//") {
        return format!("https://{rest}");
    }
    if cover.to_ascii_lowercase().starts_with("http://") {
        return format!("https://{}", &cover[7..]);
    }
    cover.to_string()
}

fn parse_duration_seconds(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_f64()
            .map(|value| value.round() as i64)
            .unwrap_or(0)
            .max(0),
        Some(Value::String(text)) => {
            let text = text.trim();
            if text.is_empty() {
                return 0;
            }
            let mut total: i64 = 0;
            for part in text.split(':') {
                let Ok(part) = part.trim().parse::<i64>() else {
                    return 0;
                };
                if part < 0 {
                    return 0;
                }
                total = total * 60 + part;
            }
            total
        }
        _ => 0,
    }
}

fn value_as_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|v| v as i64)),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn value_as_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn value_as_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => String::new(),
    }
}

pub(super) async fn bilibili_search(state: &AppState, query: &Map<String, Value>) -> Response {
    let keywords = query_str(query, "keywords").trim().to_string();
    let limit = clamped_query_int(query, "limit", 4, 20, 12);
    let offset = clamped_query_int(query, "offset", 0, i64::MAX, 0);
    if keywords.is_empty() {
        return send_json(
            json!({
                "provider": "bilibili",
                "songs": [],
                "total": 0,
                "limit": limit,
                "offset": offset,
                "nextOffset": offset,
                "hasMore": false,
            }),
            StatusCode::OK,
        );
    }
    let Some(client) = state.http.as_deref() else {
        return send_json(
            json!({ "provider": "bilibili", "error": "TLS backend unavailable", "songs": [] }),
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    };
    let page = offset / limit + 1;
    let encoded: String = url::form_urlencoded::byte_serialize(keywords.as_bytes()).collect();
    let url = format!(
        "https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword={encoded}&page={page}&page_size={limit}"
    );
    let mut body = fetch_bili_json(client, &url, BILI_SEARCH_REFERER, None).await;
    let first_ok = body
        .as_ref()
        .and_then(|value| value.get("code"))
        .and_then(value_as_i64)
        == Some(0);
    if !first_ok {
        // 匿名风控（-412）时带一个合成的 buvid3 cookie 重试一次。
        let cookie = format!("buvid3={}", random_buvid());
        body = fetch_bili_json(client, &url, BILI_SEARCH_REFERER, Some(&cookie)).await;
    }
    let Some(json_value) = body else {
        return send_json(
            json!({ "provider": "bilibili", "error": "BILIBILI_SEARCH_FAILED", "songs": [] }),
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    };
    let data = json_value.get("data").filter(|data| !data.is_null());
    if json_value.get("code").and_then(value_as_i64) != Some(0) || data.is_none() {
        let message = json_value
            .get("message")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or("BILIBILI_SEARCH_FAILED");
        return send_json(
            json!({ "provider": "bilibili", "error": message, "songs": [] }),
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    }
    let data = data.unwrap_or(&Value::Null);
    let raw_list = data
        .get("result")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut songs: Vec<Value> = Vec::new();
    for item in &raw_list {
        let Some(object) = item.as_object() else {
            continue;
        };
        let bvid = object
            .get("bvid")
            .and_then(Value::as_str)
            .map(strip_bvid)
            .unwrap_or_default();
        if bvid.is_empty() {
            continue;
        }
        let author = clean_text(
            object
                .get("author")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        let author = if author.is_empty() {
            "哔哩哔哩".to_string()
        } else {
            author
        };
        let raw_title = clean_text(
            object
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        let name = if raw_title.is_empty() {
            format!("BV{bvid}")
        } else {
            raw_title
        };
        let artist_id = object.get("mid").map(value_as_text).unwrap_or_default();
        let cover = normalize_cover(
            object
                .get("pic")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        let duration = parse_duration_seconds(object.get("duration")) * 1000;
        let play_count = object.get("play").and_then(value_as_f64).unwrap_or(0.0);
        songs.push(json!({
            "provider": "bilibili",
            "source": "bilibili",
            "type": "song",
            "id": format!("bitrack_v_{bvid}"),
            "bvid": bvid,
            "name": name,
            "artist": author,
            "artistId": artist_id,
            "album": "",
            "cover": cover,
            "duration": duration,
            "playCount": play_count,
            "playable": true,
        }));
    }
    let total = data
        .get("numResults")
        .and_then(value_as_i64)
        .unwrap_or(0)
        .max(0);
    let num_pages = data
        .get("numPages")
        .and_then(value_as_i64)
        .unwrap_or(1)
        .max(1);
    let advance = (songs.len() as i64).max(raw_list.len() as i64).max(limit);
    let next_offset = offset + advance;
    let has_more = !songs.is_empty() && page < num_pages && next_offset < total;
    send_json(
        json!({
            "provider": "bilibili",
            "songs": songs,
            "total": total,
            "limit": limit,
            "offset": offset,
            "nextOffset": next_offset,
            "hasMore": has_more,
        }),
        StatusCode::OK,
    )
}

pub(super) async fn bilibili_song_url(state: &AppState, query: &Map<String, Value>) -> Response {
    let mut bvid = strip_bvid(query_str(query, "bvid"));
    if bvid.is_empty() {
        bvid = strip_bvid(query_str(query, "id"));
    }
    if bvid.is_empty() {
        return send_json(
            json!({
                "provider": "bilibili",
                "source": "bilibili",
                "url": "",
                "playable": false,
                "error": "Missing bilibili bvid",
                "message": "缺少 B 站视频编号（BV 号）",
            }),
            StatusCode::OK,
        );
    }
    let Some(client) = state.http.as_deref() else {
        return bili_error("TLS backend unavailable");
    };
    let view_url = format!("https://api.bilibili.com/x/web-interface/view?bvid={bvid}");
    let Some(view_json) = fetch_bili_json(client, &view_url, BILI_REFERER, None).await else {
        return bili_error("BILIBILI_VIEW_FAILED");
    };
    let view_data = view_json.get("data").filter(|data| !data.is_null());
    if view_json.get("code").and_then(value_as_i64) != Some(0) || view_data.is_none() {
        let message = view_json
            .get("message")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or("BILIBILI_VIEW_FAILED");
        return bili_error(message);
    }
    let view_data = view_data.unwrap_or(&Value::Null);
    let mut cid = query_str(query, "cid").trim().parse::<i64>().unwrap_or(0);
    if cid <= 0 {
        cid = view_data.get("cid").and_then(value_as_i64).unwrap_or(0);
    }
    if cid <= 0 {
        cid = view_data
            .get("pages")
            .and_then(Value::as_array)
            .and_then(|pages| pages.first())
            .and_then(|page| page.get("cid"))
            .and_then(value_as_i64)
            .unwrap_or(0);
    }
    if cid <= 0 {
        return bili_error("BILIBILI_CID_MISSING");
    }
    let quality = query_str(query, "quality").trim().to_ascii_lowercase();
    let primary_url = format!(
        "https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}&fnval=16&fnver=0&fourk=1&qn=80"
    );
    let mut play_json = fetch_bili_json(client, &primary_url, BILI_REFERER, None).await;
    let primary_ok = play_json
        .as_ref()
        .map(|value| {
            value.get("code").and_then(value_as_i64) == Some(0)
                && value
                    .get("data")
                    .map(|data| !data.is_null())
                    .unwrap_or(false)
        })
        .unwrap_or(false);
    if !primary_ok {
        let fallback_url =
            format!("https://api.bilibili.com/x/player/playurl?fnval=16&bvid={bvid}&cid={cid}");
        play_json = fetch_bili_json(client, &fallback_url, BILI_REFERER, None).await;
    }
    let Some(play_json) = play_json else {
        return bili_error("BILIBILI_PLAYURL_FAILED");
    };
    let play_data = play_json.get("data").filter(|data| !data.is_null());
    if play_json.get("code").and_then(value_as_i64) != Some(0) || play_data.is_none() {
        let message = play_json
            .get("message")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or("BILIBILI_PLAYURL_FAILED");
        return bili_error(message);
    }
    let play_data = play_data.unwrap_or(&Value::Null);
    let mut streams: Vec<BiliAudioStream> = play_data
        .get("dash")
        .and_then(|dash| dash.get("audio"))
        .and_then(Value::as_array)
        .map(|audios| {
            audios
                .iter()
                .filter_map(|audio| {
                    let url = audio
                        .get("baseUrl")
                        .or_else(|| audio.get("base_url"))
                        .and_then(Value::as_str)
                        .filter(|url| !url.is_empty())?;
                    let bandwidth = audio.get("bandwidth").and_then(value_as_f64).unwrap_or(0.0);
                    let mime = audio
                        .get("mimeType")
                        .or_else(|| audio.get("mime_type"))
                        .and_then(Value::as_str)
                        .unwrap_or("audio/mp4")
                        .to_string();
                    let codecs = audio
                        .get("codecs")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    Some((url.to_string(), bandwidth, mime, codecs))
                })
                .collect()
        })
        .unwrap_or_default();
    streams.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let picked: Option<(&BiliAudioStream, &str)> = if streams.is_empty() {
        None
    } else if quality == "standard" || quality == "low" || quality == "std" {
        streams.last().map(|stream| (stream, "standard"))
    } else if quality == "exhigh" || quality == "medium" || quality == "high" || quality == "hq" {
        streams
            .get(1.min(streams.len() - 1))
            .map(|stream| (stream, "exhigh"))
    } else {
        streams.first().map(|stream| (stream, "hires"))
    };
    let (url, level, br, mime_type, codecs) = if let Some((stream, level)) = picked {
        (
            stream.0.clone(),
            level.to_string(),
            stream.1,
            stream.2.clone(),
            stream.3.clone(),
        )
    } else if let Some(durl) = play_data
        .get("durl")
        .and_then(Value::as_array)
        .and_then(|list| list.first())
        .and_then(|item| item.get("url"))
        .and_then(Value::as_str)
    {
        (
            durl.to_string(),
            "standard".to_string(),
            0.0,
            "video/mp4".to_string(),
            String::new(),
        )
    } else {
        return bili_error("BILIBILI_NO_AUDIO_STREAM");
    };
    let raw_title = clean_text(
        view_data
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let name = if raw_title.is_empty() {
        format!("BV{bvid}")
    } else {
        raw_title
    };
    let raw_owner = clean_text(
        view_data
            .get("owner")
            .and_then(|owner| owner.get("name"))
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let artist = if raw_owner.is_empty() {
        "哔哩哔哩".to_string()
    } else {
        raw_owner
    };
    let cover = normalize_cover(
        view_data
            .get("pic")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let duration = view_data
        .get("duration")
        .and_then(value_as_f64)
        .unwrap_or(0.0)
        * 1000.0;
    send_json(
        json!({
            "provider": "bilibili",
            "source": "bilibili",
            "playable": true,
            "url": url,
            "level": level,
            "br": br,
            "mimeType": mime_type,
            "codecs": codecs,
            "bvid": bvid,
            "cid": cid,
            "name": name,
            "artist": artist,
            "cover": cover,
            "duration": duration,
            "loggedIn": false,
            "trial": false,
        }),
        StatusCode::OK,
    )
}

pub(super) async fn bilibili_lyric() -> Response {
    send_json(
        json!({ "provider": "bilibili", "lyric": "", "tlyric": "", "error": "" }),
        StatusCode::OK,
    )
}
