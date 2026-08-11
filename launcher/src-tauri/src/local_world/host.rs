use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::contracts::{LocalWorldIntent, LocalWorldSnapshot};
use super::control::{decode_control_request, LocalWorldControlError};
use super::supervisor::LocalWorldSupervisor;

pub async fn dispatch_intent(
    supervisor: &LocalWorldSupervisor,
    intent: LocalWorldIntent,
) -> Result<LocalWorldSnapshot, LocalWorldControlError> {
    let snapshot = match intent {
        LocalWorldIntent::Snapshot => supervisor.snapshot().await,
        LocalWorldIntent::Start => supervisor.start().await,
        LocalWorldIntent::Retry => supervisor.retry().await,
        LocalWorldIntent::Stop => supervisor.stop().await,
    };
    snapshot.map_err(|_| LocalWorldControlError::Unavailable)
}

#[cfg(windows)]
pub async fn serve(
    supervisor: Arc<LocalWorldSupervisor>,
    instance_nonce: Arc<String>,
) -> Result<(), LocalWorldControlError> {
    use super::control::windows_pipe;

    let stop_requested = Arc::new(AtomicBool::new(false));
    loop {
        let supervisor = supervisor.clone();
        let nonce = instance_nonce.clone();
        let stop = stop_requested.clone();
        windows_pipe::serve_one(move |frame| async move {
            let request = decode_control_request(&frame, &nonce)?;
            let snapshot = dispatch_intent(&supervisor, request.intent).await?;
            if request.intent == LocalWorldIntent::Stop {
                stop.store(true, Ordering::SeqCst);
            }
            serde_json::to_vec(&snapshot).map_err(|_| LocalWorldControlError::Invalid)
        })
        .await?;
        if stop_requested.load(Ordering::SeqCst) {
            return Ok(());
        }
    }
}

pub fn fail_closed_until_runtime_is_provisioned() -> ! {
    std::process::exit(78)
}
