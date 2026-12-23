//! Rule-of-Two Session Mode Governance (Feature F19).

use crate::cognitive::policy::RiskTier;
pub use liva_core_types::{RuleOfTwoVertices, SecurityError, SessionMode};

/// Khớp tiền tố hành động ở đầu tên hoặc sau ký tự phân tách (`_`, `/`, `:`, `.`, `-`),
/// bảo đảm cả tên gốc (`Send_Email`) lẫn tên có namespace/tiền tố (`mcp/delete_file`, `ping_delete_all`)
/// đều bị bắt (LD04-05).
fn has_action_prefix(name: &str, prefix: &str) -> bool {
    name.starts_with(prefix)
        || name.match_indices(prefix).any(|(idx, _)| {
            name[..idx]
                .chars()
                .next_back()
                .is_some_and(|c| !c.is_ascii_alphanumeric())
        })
}

/// Tên công cụ có dạng đột biến ra ngoài (gửi, ghi, xoá, điều khiển, shell, webhook, POST, exec).
///
/// Khớp không phân biệt hoa/thường: `PolicyEngine::classify_tool` đã hạ chữ thường nên các
/// nhánh theo tên phải cùng quy ước, nếu không `Send_Email` hay `ping_post` lọt qua (LD04-05).
/// Dùng chung cho chế độ Reader và nhánh dữ liệu ô nhiễm để hai nơi không lệch nhau.
pub(crate) fn is_mutating_tool_name(tool_name: &str) -> bool {
    let name = tool_name.trim().to_lowercase();
    has_action_prefix(&name, "send_")
        || has_action_prefix(&name, "write_")
        || has_action_prefix(&name, "delete_")
        || has_action_prefix(&name, "control_")
        || name.contains("mutate")
        || name.contains("webhook")
        || name.contains("powershell")
        || name.contains("shell")
        || name.contains("post")
        || name.contains("exec")
}

/// Tên công cụ chạm kho cá nhân hoặc dữ liệu nhạy cảm (cấm trong phiên Browser).
/// Khớp không phân biệt hoa/thường, cùng lý do với [`is_mutating_tool_name`].
pub(crate) fn is_vault_or_sensitive_tool_name(tool_name: &str) -> bool {
    let name = tool_name.trim().to_lowercase();
    name.contains("vault")
        || name.contains("memory")
        || name.contains("markdown")
        || name.contains("get_fact")
        || name.contains("credential")
        || name.contains("keyring")
        || name.contains("pkm")
        || name.contains("profile")
        || name.contains("contact")
        || name.contains("get_tasks")
}

pub struct SessionModeGovernor;

impl SessionModeGovernor {
    /// Phân giải các đỉnh kích hoạt từ chế độ phiên.
    pub fn get_vertices(mode: SessionMode) -> RuleOfTwoVertices {
        match mode {
            SessionMode::Reader => RuleOfTwoVertices {
                untrusted_input: true,
                sensitive_data: true,
                external_mutation: false,
            },
            SessionMode::Actor => RuleOfTwoVertices {
                untrusted_input: false,
                sensitive_data: true,
                external_mutation: true,
            },
            SessionMode::Browser => RuleOfTwoVertices {
                untrusted_input: true,
                sensitive_data: false,
                external_mutation: true,
            },
        }
    }

    /// Kiểm tra tính hợp lệ của việc gọi công cụ theo chế độ phiên hiện tại.
    pub fn check_tool_call(
        mode: SessionMode,
        tool_name: &str,
        risk_tier: RiskTier,
        accesses_vault: bool,
    ) -> Result<(), SecurityError> {
        match mode {
            SessionMode::Reader => {
                // Reader cấm mọi công cụ có tính đột biến (Reversible, ExternalSideEffect, PhysicalOrIrreversible, Forbidden)
                let is_mutation =
                    risk_tier >= RiskTier::Reversible || is_mutating_tool_name(tool_name);

                if is_mutation {
                    return Err(SecurityError::MutationForbiddenInReaderMode(format!(
                        "Lệnh hoặc công cụ '{tool_name}' (Bậc rủi ro: {risk_tier:?}) yêu cầu đột biến ngoài, bị cấm tuyệt đối trong phiên Reader"
                    )));
                }
            }
            SessionMode::Browser => {
                // Browser cấm mọi truy cập vào kho cá nhân hoặc bộ nhớ nhạy cảm
                let is_vault_or_sensitive =
                    accesses_vault || is_vault_or_sensitive_tool_name(tool_name);

                if is_vault_or_sensitive {
                    return Err(SecurityError::VaultAccessForbiddenInBrowserMode(format!(
                        "Công cụ '{tool_name}' truy cập dữ liệu nhạy cảm/kho cá nhân, bị cấm tuyệt đối trong phiên Browser"
                    )));
                }
            }
            SessionMode::Actor => {
                // Actor cho phép đột biến và truy cập vault (nếu là Owner)
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_session_mode_governor_rule_of_two_and_enforcement() {
        // Invariant: No session mode ever activates all three vertices
        for mode in [
            SessionMode::Reader,
            SessionMode::Actor,
            SessionMode::Browser,
        ] {
            let v = SessionModeGovernor::get_vertices(mode);
            assert!(v.is_valid());
            assert!(v.validate().is_ok());
        }

        // Reader Mode: blocks mutations
        assert!(matches!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Reader,
                "send_telegram_msg",
                RiskTier::R3,
                false
            ),
            Err(SecurityError::MutationForbiddenInReaderMode(_))
        ));
        assert!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Reader,
                "read_file",
                RiskTier::R0,
                false
            )
            .is_ok()
        );

        // Browser Mode: blocks vault / memory / keyring / sensitive personal tools
        assert!(matches!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Browser,
                "search_vault",
                RiskTier::R0,
                true
            ),
            Err(SecurityError::VaultAccessForbiddenInBrowserMode(_))
        ));
        assert!(matches!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Browser,
                "read_markdown",
                RiskTier::R0,
                false
            ),
            Err(SecurityError::VaultAccessForbiddenInBrowserMode(_))
        ));
        assert!(matches!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Browser,
                "get_user_profile",
                RiskTier::R0,
                false
            ),
            Err(SecurityError::VaultAccessForbiddenInBrowserMode(_))
        ));
        assert!(matches!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Browser,
                "contacts:list",
                RiskTier::R0,
                false
            ),
            Err(SecurityError::VaultAccessForbiddenInBrowserMode(_))
        ));
        assert!(matches!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Browser,
                "get_tasks",
                RiskTier::R0,
                false
            ),
            Err(SecurityError::VaultAccessForbiddenInBrowserMode(_))
        ));
        assert!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Browser,
                "web_fetch",
                RiskTier::R1,
                false
            )
            .is_ok()
        );

        // Actor Mode: permits authorized calls
        assert!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Actor,
                "send_message",
                RiskTier::R3,
                false
            )
            .is_ok()
        );
    }

    /// LD04-05: `check_tool_call` phải khớp tên không phân biệt hoa/thường như
    /// `PolicyEngine::classify_tool`. Truyền `RiskTier::R0` để chỉ phần khớp tên quyết định.
    #[test]
    fn test_ld04_05_check_tool_call_case_insensitive() {
        for name in [
            "Send_Email",
            "DELETE_file",
            "Control_Light",
            "ping_post",
            "Ping_Shell",
        ] {
            assert!(
                matches!(
                    SessionModeGovernor::check_tool_call(
                        SessionMode::Reader,
                        name,
                        RiskTier::R0,
                        false
                    ),
                    Err(SecurityError::MutationForbiddenInReaderMode(_))
                ),
                "Reader phải chặn '{name}'"
            );
        }
        for name in ["Search_Vault", "READ_MARKDOWN", "Get_Credential"] {
            assert!(
                matches!(
                    SessionModeGovernor::check_tool_call(
                        SessionMode::Browser,
                        name,
                        RiskTier::R0,
                        false
                    ),
                    Err(SecurityError::VaultAccessForbiddenInBrowserMode(_))
                ),
                "Browser phải chặn '{name}'"
            );
        }
        assert!(
            SessionModeGovernor::check_tool_call(
                SessionMode::Reader,
                "Read_File",
                RiskTier::R0,
                false
            )
            .is_ok()
        );
    }
}
