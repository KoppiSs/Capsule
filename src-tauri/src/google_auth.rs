use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use oauth2::basic::BasicClient;
use oauth2::{
    AuthUrl, AuthorizationCode, ClientId, ClientSecret, CsrfToken, HttpRequest, HttpResponse,
    PkceCodeChallenge, RedirectUrl, RefreshToken, Scope, TokenResponse, TokenUrl,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use url::Url;

const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_CALENDAR_READONLY_SCOPE: &str = "https://www.googleapis.com/auth/calendar.readonly";
const TOKEN_FILE_NAME: &str = "google_oauth_tokens.json";
const OAUTH_TIMEOUT: Duration = Duration::from_secs(120);
const REFRESH_LEEWAY_SECS: u64 = 60;

static TOKEN_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();

fn token_mutex() -> &'static Mutex<()> {
    TOKEN_MUTEX.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenStore {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: u64,
    pub client_id: String,
    pub client_secret: Option<String>,
}

fn current_unix_timestamp() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|e| format!("System clock error: {e}"))
}

fn token_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {e}"))?;
    Ok(dir.join(TOKEN_FILE_NAME))
}

fn save_token_store(app: &AppHandle, store: &TokenStore) -> Result<(), String> {
    let path = token_file_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create app data directory: {e}"))?;
    }
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed to serialize token store: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("Failed to write token store: {e}"))
}

fn load_token_store(app: &AppHandle) -> Result<TokenStore, String> {
    let path = token_file_path(app)?;
    let contents = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read token store: {e}"))?;
    serde_json::from_str(&contents).map_err(|e| format!("Failed to parse token store: {e}"))
}

fn build_oauth_client(
    client_id: String,
    client_secret: Option<String>,
    redirect_uri: Option<String>,
) -> Result<BasicClient, String> {
    let auth_url = AuthUrl::new(GOOGLE_AUTH_URL.to_string())
        .map_err(|e| format!("Invalid Google auth URL: {e}"))?;
    let token_url = TokenUrl::new(GOOGLE_TOKEN_URL.to_string())
        .map_err(|e| format!("Invalid Google token URL: {e}"))?;

    let mut client = BasicClient::new(
        ClientId::new(client_id),
        client_secret.map(ClientSecret::new),
        auth_url,
        Some(token_url),
    );

    if let Some(uri) = redirect_uri {
        let redirect = RedirectUrl::new(uri)
            .map_err(|e| format!("Invalid redirect URI: {e}"))?;
        client = client.set_redirect_uri(redirect);
    }

    Ok(client)
}

#[derive(Debug)]
struct HttpClientError(String);

impl std::fmt::Display for HttpClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for HttpClientError {}

async fn async_http_client(request: HttpRequest) -> Result<HttpResponse, HttpClientError> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| HttpClientError(format!("Failed to build HTTP client: {e}")))?;

    let method = reqwest::Method::from_bytes(request.method.as_str().as_bytes())
        .map_err(|e| HttpClientError(format!("Invalid HTTP method: {e}")))?;

    let mut req_builder = client.request(method, request.url.as_str());
    for (name, value) in request.headers.iter() {
        req_builder = req_builder.header(name.as_str(), value.as_bytes());
    }

    let response = req_builder
        .body(request.body)
        .send()
        .await
        .map_err(|e| HttpClientError(format!("HTTP request failed: {e}")))?;

    let status_code = oauth2::http::StatusCode::from_u16(response.status().as_u16())
        .map_err(|e| HttpClientError(format!("Invalid HTTP status code: {e}")))?;

    let mut headers = oauth2::http::HeaderMap::new();
    for (name, value) in response.headers().iter() {
        let header_name = oauth2::http::HeaderName::from_bytes(name.as_str().as_bytes())
            .map_err(|e| HttpClientError(format!("Invalid response header name: {e}")))?;
        let header_value = oauth2::http::HeaderValue::from_bytes(value.as_bytes())
            .map_err(|e| HttpClientError(format!("Invalid response header value: {e}")))?;
        headers.append(header_name, header_value);
    }

    let body = response
        .bytes()
        .await
        .map_err(|e| HttpClientError(format!("Failed to read HTTP response body: {e}")))?
        .to_vec();

    Ok(HttpResponse {
        status_code,
        headers,
        body,
    })
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    body: &str,
) -> Result<(), String> {
    let response = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(response.as_bytes())
        .await
        .map_err(|e| format!("Failed to write HTTP response: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("Failed to flush HTTP response: {e}"))?;
    let _ = stream.shutdown().await;
    Ok(())
}

fn callback_html(title: &str, heading: &str, message: &str) -> String {
    format!(
        "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;\
         justify-content:center;min-height:100vh;margin:0;background:#111;color:#f5f5f5;}}\
         .card{{background:#1c1c1e;border:1px solid #2c2c2e;border-radius:12px;padding:32px;\
         max-width:420px;text-align:center;box-shadow:0 12px 32px rgba(0,0,0,.4);}}\
         h1{{margin:0 0 12px;font-size:20px;}}p{{margin:0;color:#b0b0b5;font-size:14px;}}</style>\
         </head><body><div class=\"card\"><h1>{heading}</h1><p>{message}</p></div></body></html>"
    )
}

async fn await_oauth_callback(
    listener: TcpListener,
    port: u16,
    expected_state: &str,
) -> Result<String, String> {
    tokio::time::timeout(OAUTH_TIMEOUT, async {
        loop {
            let (mut stream, _) = listener
                .accept()
                .await
                .map_err(|e| format!("Failed to accept OAuth callback connection: {e}"))?;

            let mut reader = BufReader::new(&mut stream);
            let mut request_line = String::new();
            let bytes_read = reader
                .read_line(&mut request_line)
                .await
                .map_err(|e| format!("Failed to read OAuth callback request: {e}"))?;

            if bytes_read == 0 {
                continue;
            }

            let mut parts = request_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let target = parts.next().unwrap_or("/");

            if method != "GET" {
                let html = callback_html("Bad Request", "Invalid Request", "Expected HTTP GET.");
                let _ = write_http_response(&mut stream, "400 Bad Request", &html).await;
                continue;
            }

            if target == "/favicon.ico" {
                let _ = write_http_response(&mut stream, "404 Not Found", "").await;
                continue;
            }

            let parsed_url = Url::parse(&format!("http://127.0.0.1:{port}{target}"))
                .map_err(|e| format!("Failed to parse OAuth callback URL: {e}"))?;

            let mut code: Option<String> = None;
            let mut state: Option<String> = None;
            let mut error: Option<String> = None;

            for (key, value) in parsed_url.query_pairs() {
                match key.as_ref() {
                    "code" => code = Some(value.into_owned()),
                    "state" => state = Some(value.into_owned()),
                    "error" => error = Some(value.into_owned()),
                    _ => {}
                }
            }

            if let Some(err) = error {
                let html = callback_html(
                    "Authorization Failed",
                    "Google Sign-In Cancelled",
                    "Authorization was denied or cancelled. You can close this tab.",
                );
                let _ = write_http_response(&mut stream, "400 Bad Request", &html).await;
                return Err(format!("OAuth authorization error: {err}"));
            }

            if state.as_deref() != Some(expected_state) {
                let html = callback_html(
                    "Authorization Failed",
                    "State Mismatch",
                    "Invalid OAuth state parameter. You can close this tab and try again.",
                );
                let _ = write_http_response(&mut stream, "400 Bad Request", &html).await;
                return Err("OAuth state mismatch".to_string());
            }

            if let Some(auth_code) = code {
                let html = callback_html(
                    "Google Connected",
                    "Connected! You can close this tab.",
                    "Authorization succeeded. Return to Capsule.",
                );
                write_http_response(&mut stream, "200 OK", &html).await?;
                return Ok(auth_code);
            }

            let html = callback_html(
                "Authorization Failed",
                "Missing Authorization Code",
                "No authorization code was received. You can close this tab and try again.",
            );
            let _ = write_http_response(&mut stream, "400 Bad Request", &html).await;
            return Err("Missing authorization code in OAuth callback".to_string());
        }
    })
    .await
    .map_err(|_| "Timed out waiting for Google OAuth callback (2 minutes)".to_string())?
}

pub async fn start_google_oauth(
    app: AppHandle,
    client_id: String,
    client_secret: Option<String>,
) -> Result<(), String> {
    let trimmed_client_id = client_id.trim().to_string();
    if trimmed_client_id.is_empty() {
        return Err("Google OAuth client_id must not be empty".to_string());
    }
    let normalized_secret = client_secret.and_then(|s| {
        let trimmed = s.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind local OAuth callback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect local OAuth callback port: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}");

    let client = build_oauth_client(
        trimmed_client_id.clone(),
        normalized_secret.clone(),
        Some(redirect_uri),
    )?;

    let (pkce_challenge, pkce_verifier) = PkceCodeChallenge::new_random_sha256();
    let (auth_url, csrf_token) = client
        .authorize_url(CsrfToken::new_random)
        .add_scope(Scope::new(GOOGLE_CALENDAR_READONLY_SCOPE.to_string()))
        .add_extra_param("access_type", "offline")
        .add_extra_param("prompt", "consent")
        .set_pkce_challenge(pkce_challenge)
        .url();

    app.opener()
        .open_url(auth_url.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open browser for Google sign-in: {e}"))?;

    let code = await_oauth_callback(listener, port, csrf_token.secret()).await?;

    let token_response = client
        .exchange_code(AuthorizationCode::new(code))
        .set_pkce_verifier(pkce_verifier)
        .request_async(async_http_client)
        .await
        .map_err(|e| format!("Failed to exchange OAuth code for tokens: {e}"))?;

    let now = current_unix_timestamp()?;
    let expires_in = token_response
        .expires_in()
        .map(|d| d.as_secs())
        .unwrap_or(3600);

    let store = TokenStore {
        access_token: token_response.access_token().secret().clone(),
        refresh_token: token_response
            .refresh_token()
            .map(|t| t.secret().clone())
            .unwrap_or_default(),
        expires_at: now.saturating_add(expires_in),
        client_id: trimmed_client_id,
        client_secret: normalized_secret,
    };

    let _guard = token_mutex().lock().await;
    save_token_store(&app, &store)
}

pub async fn get_valid_access_token(app: &AppHandle) -> Result<String, String> {
    let _guard = token_mutex().lock().await;
    let mut store = load_token_store(app)?;
    let now = current_unix_timestamp()?;

    if store.expires_at > now.saturating_add(REFRESH_LEEWAY_SECS) {
        return Ok(store.access_token);
    }

    if store.refresh_token.is_empty() {
        return Err("No refresh token stored; please sign in to Google again".to_string());
    }

    let client = build_oauth_client(store.client_id.clone(), store.client_secret.clone(), None)?;
    let refresh_token = RefreshToken::new(store.refresh_token.clone());

    let token_response = client
        .exchange_refresh_token(&refresh_token)
        .request_async(async_http_client)
        .await
        .map_err(|e| format!("Failed to refresh Google access token: {e}"))?;

    let refreshed_at = current_unix_timestamp()?;
    let expires_in = token_response
        .expires_in()
        .map(|d| d.as_secs())
        .unwrap_or(3600);

    store.access_token = token_response.access_token().secret().clone();
    if let Some(new_refresh_token) = token_response.refresh_token() {
        store.refresh_token = new_refresh_token.secret().clone();
    }
    store.expires_at = refreshed_at.saturating_add(expires_in);

    save_token_store(app, &store)?;
    Ok(store.access_token)
}

#[tauri::command]
pub async fn google_sign_in(
    app: AppHandle,
    client_id: String,
    client_secret: Option<String>,
) -> Result<(), String> {
    start_google_oauth(app, client_id, client_secret).await
}

#[tauri::command]
pub async fn google_sign_out(app: AppHandle) -> Result<(), String> {
    let _guard = token_mutex().lock().await;
    let path = token_file_path(&app)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to delete Google token store: {e}")),
    }
}

#[tauri::command]
pub fn google_auth_status(app: AppHandle) -> bool {
    match load_token_store(&app) {
        Ok(store) => !store.access_token.is_empty() || !store.refresh_token.is_empty(),
        Err(_) => false,
    }
}
