//! One offline SenseVoice worker per recording, with PCM only on stdin.
use std::{process::Stdio, time::Duration};
use tauri::ipc::{InvokeBody, Request};
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex, time::timeout};

const MISSING: &str = "离线语音包缺失或损坏。请完整解压便携包，保留 costhub.exe 旁的 voice 文件夹。";

#[tauri::command]
pub fn voice_package_status() -> Result<(), String> {
    let dir = std::env::current_exe().map_err(|_| "无法定位本机程序")?.with_file_name("voice");
    for (name, bytes) in [("model.int8.onnx", 239233841), ("tokens.txt", 315894), ("silero_vad.onnx", 1807522)] {
        if !dir.join(name).metadata().is_ok_and(|m| m.is_file() && m.len() == bytes) {
            return Err(format!("{MISSING} 请检查 {name}"));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn transcribe_voice(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(pcm) = request.body() else {
        return Err("请重新录音".into());
    };
    if pcm.len() % 2 != 0 || !(8_000..=120 * 32_000).contains(&pcm.len()) {
        return Err("请录制 0.25 至 120 秒的语音".into());
    }
    static BUSY: Mutex<()> = Mutex::const_new(());
    let _guard = BUSY
        .try_lock()
        .map_err(|_| "上段录音仍在处理，请稍后重试")?;
    let exe = std::env::current_exe().map_err(|_| "无法定位本机程序")?;
    let models = exe.with_file_name("voice");
    voice_package_status()?;
    let (node, root) = tauri::async_runtime::spawn_blocking(crate::dsh_runtime::voice_runtime)
        .await
        .map_err(|_| "本机语音引擎初始化失败，请重启后重试")??;
    let mut cmd = Command::new(node);
    cmd.current_dir(root)
        .env_clear()
        // Node's Windows crypto initialization needs the system directory.
        .env(
            "SystemRoot",
            std::env::var_os("SystemRoot").unwrap_or_default(),
        )
        .arg("-e")
        .arg(include_str!("voice_input.cjs"))
        .arg(models)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let out = timeout(Duration::from_secs(120), async {
        let mut child = cmd.spawn()?;
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("stdin"))?;
        input.write_all(pcm).await?;
        drop(input);
        child.wait_with_output().await
    })
    .await
    .map_err(|_| "本机转写超时，请缩短录音后重试")?
    .map_err(|_| "无法启动本机语音引擎，请重启后重试")?;
    if out.status.code() == Some(2) {
        return Err(MISSING.into());
    }
    if !out.status.success() {
        return Err("本机转写失败，请检查内存是否充足，或换一段录音再试。".into());
    }
    let text = String::from_utf8(out.stdout).map_err(|_| "转写返回了无效文字")?;
    if text.trim().is_empty() {
        return Err("没听清说话内容，请靠近麦克风再试。".into());
    }
    Ok(text)
}
