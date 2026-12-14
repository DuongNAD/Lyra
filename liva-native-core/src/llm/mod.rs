pub mod decision;
pub mod embed;
pub mod embedder;
pub mod embedding;
pub mod engine;
pub mod expert_governor;
pub mod kv_cache_file;
pub mod output_filter;
pub mod prompt;
pub mod sampler;
pub mod scoped_tool_registry;
pub mod service;
pub mod sidecar;
pub mod tool_calling;
pub mod tool_insurance;
pub mod trust_cache;

/// Dựng danh sách tin cho prompt của đường thoại từ `messages` của trạng thái
/// (đã cắt cửa sổ). Dùng chung cho node `chat_completion` và prefill trước từ
/// bản STT tạm (N25) để hai bên ra CÙNG tiền tố token. Mọi checkpoint cũ thiếu
/// tin `system` hoặc mang `PERSONA_LIVA` bản cũ đều được chuẩn hoá về
/// `persona::PERSONA_LIVA` hiện hành ở vị trí `0` (N2-T3) để không làm trượt
/// KV-cache đã warm-up. Chưa gồm ký ức RAG: ký ức nằm sau câu người dùng
/// (thiết kế A) nên không đổi tiền tố.
pub fn chat_messages_from_state(messages: &[serde_json::Value]) -> Vec<ChatMessage> {
    let mut chat_messages: Vec<ChatMessage> = messages
        .iter()
        .map(|msg| ChatMessage {
            role: msg
                .get("role")
                .and_then(|r| r.as_str())
                .unwrap_or("user")
                .to_string(),
            content: msg
                .get("content")
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .to_string(),
        })
        .collect();
    match chat_messages.iter().position(|m| m.role == "system") {
        Some(0) => {
            if chat_messages[0].content != persona::PERSONA_LIVA {
                chat_messages[0].content = persona::PERSONA_LIVA.to_string();
            }
        }
        Some(idx) => {
            chat_messages.remove(idx);
            chat_messages.insert(
                0,
                ChatMessage {
                    role: "system".to_string(),
                    content: persona::PERSONA_LIVA.to_string(),
                },
            );
        }
        None => {
            chat_messages.insert(
                0,
                ChatMessage {
                    role: "system".to_string(),
                    content: persona::PERSONA_LIVA.to_string(),
                },
            );
        }
    }
    chat_messages
}

pub use decision::{
    DecisionDistribution, DecisionOption, ScoredDecisionOption, compile_decision_prompt,
    compute_decision_distribution, render_decision_turn, resolve_model_option_tokens,
    resolve_option_token_with,
};
pub use embed::get_embedding;
pub use engine::{
    CompletionOutput, LlamaEngine, LlamaRouterManager, StopReason, nen_sinh_tiep,
    nen_sinh_tiep_async,
};
pub use expert_governor::{ExpertSwapGovernor, ModelRole, SwapDecision};
pub use output_filter::{
    CLOSE_TAGS, OPEN_TAGS, ReasoningStreamSplitter, StreamChunk, TauriIpcChunk, VisibleOutputFilter,
};
pub use prompt::persona;
pub use prompt::{
    ChatMessage, DynamicPromptAssembler, PromptAssemblyError, PromptBudget, PromptSlice,
    SkillDefinition, SlicePriority, compile_gemma_prompt, compile_prompt,
};
pub use sampler::{create_greedy_sampler, create_sampler};
pub use scoped_tool_registry::{
    CallToolResult, CommandPrincipal, NativeScopedToolRegistry, ScopeGuard, ScopedTool,
    ScopedToolRegistry, Tool, ToolContent, ToolError, ToolExecError, ToolExecPolicy,
    ToolExecutionContext, ToolScope, ToolScopeKind, async_trait,
};
pub use service::{LlmService, SharedRouter, VlmUnloadOutcome, reclaim_vlm_slot_if_idle};
pub use sidecar::{
    FallbackAction, KvPrecision, LlamaHttpClient, LlamaSidecarClient, LlamaSidecarSupervisor,
    SidecarConfig, SidecarError, SidecarSlot, SlotActionResponse, SlotId, VramGovernor,
    VramPressureAssessment, VramPressureTier, VramSupervisor, allocate_ephemeral_port,
    generate_csprng_key,
};
pub use tool_calling::{CatalogTool, ExecPolicy, Selection, ToolCatalog};
pub use tool_insurance::{
    EscalationReason, HmacReceiptVerifier, InsuranceAction, MAX_SCHEMA_RETRIES,
    MAX_TOOL_CHAIN_DEPTH, ToolCallReceipt, ToolInsuranceEngine, canonical_json_hash,
    compute_hmac_sha256, verify_hmac_constant_time,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_messages_from_state_chuan_hoa_persona_cu_va_khop_tien_to_phien_moi() {
        let stale = vec![
            serde_json::json!({"role": "system", "content": "old persona before upgrade"}),
            serde_json::json!({"role": "user", "content": "Xin chào"}),
            serde_json::json!({"role": "assistant", "content": "Chào bạn!"}),
        ];
        let converted = chat_messages_from_state(&stale);
        assert_eq!(converted.len(), 3);
        assert_eq!(converted[0].role, "system");
        assert_eq!(converted[0].content, persona::PERSONA_LIVA);
        assert_eq!(converted[1].role, "user");
        assert_eq!(converted[1].content, "Xin chào");
        assert_eq!(converted[2].role, "assistant");
        assert_eq!(converted[2].content, "Chào bạn!");

        let fresh =
            chat_messages_from_state(&[serde_json::json!({"role": "user", "content": "Xin chào"})]);
        assert_eq!(
            (&converted[0].role, &converted[0].content),
            (&fresh[0].role, &fresh[0].content),
            "tin system phải trùng khớp tuyệt đối để giữ KV warm-up prefix"
        );
    }

    #[test]
    fn chat_messages_from_state_chen_persona_khi_thieu_hoac_lech_vi_tri() {
        let displaced = vec![
            serde_json::json!({"role": "user", "content": "câu 1"}),
            serde_json::json!({"role": "system", "content": "system sai vị trí"}),
            serde_json::json!({"role": "assistant", "content": "đáp 1"}),
        ];
        let converted = chat_messages_from_state(&displaced);
        assert_eq!(converted.len(), 3);
        assert_eq!(converted[0].role, "system");
        assert_eq!(converted[0].content, persona::PERSONA_LIVA);
        assert_eq!(converted[1].content, "câu 1");
        assert_eq!(converted[2].content, "đáp 1");
    }
}
