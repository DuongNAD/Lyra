//! Dynamic Tool Pruning based on turn principal authority tier (Feature F21 / N2-T4a / K276).

use crate::authorization::principal::{AuthorityTier, ContactTrustLevel, Principal};
use crate::llm::tool_calling::CatalogTool;
use liva_core_types::CommandPrincipal;

pub struct DynamicToolPruner;

impl DynamicToolPruner {
    pub fn classify_tool_requirement(tool_name: &str) -> AuthorityTier {
        let name = tool_name.to_lowercase();

        // Owner-Only: System, shell, disk mutation, config, wallet, secrets, CUA
        if name.contains("bash")
            || name.contains("shell")
            || name.contains("exec")
            || name.contains("powershell")
            || name.contains("cmd")
            || name.contains("cua:")
            || name.starts_with("cua_")
            || name.contains("os_control")
            || name.contains("terminal")
            || name.contains("file_write")
            || name.contains("write_markdown")
            || name.contains("delete_file")
            || name.contains("import_avatar")
            || name.contains("delete_avatar")
            || name.contains("keyring")
            || name.contains("secret")
            || name.contains("wallet")
            || name.contains("payment")
            || name.contains("transfer")
            || name.contains("update_config")
            || name.contains("toggle_skill")
            || name.contains("memory:delete")
            || name.contains("memory:sweep")
            || name.contains("reset_memory")
            || name.contains("system:shutdown")
            || name.contains("system:reboot")
            || name.contains("kill_process")
        {
            return AuthorityTier::Owner;
        }

        // Known Contact: Controlled memos, schedule availability
        if name.contains("leave_message")
            || name.contains("check_availability")
            || name.contains("get_calendar_free_busy")
            || name.contains("read_public_bio")
        {
            return AuthorityTier::KnownContact;
        }

        // Untrusted / Public: Read-only safe queries
        if name.contains("get_weather")
            || name.contains("get_time")
            || name.contains("search_public")
            || name.contains("ping")
        {
            return AuthorityTier::Untrusted;
        }

        // Fail-closed default
        AuthorityTier::Owner
    }

    pub fn prune_tools(tools: &[CatalogTool], principal: &Principal) -> Vec<CatalogTool> {
        let user_tier = principal.authority_tier();
        tools
            .iter()
            .filter(|t| Self::classify_tool_requirement(&t.name) <= user_tier)
            .cloned()
            .collect()
    }

    /// N2-T4a / K276: Ánh xạ mặc định **fail-closed** từ đường vào văn bản (`entry_path`)
    /// sang [`Principal`] khi người gọi không truyền principal tường minh:
    /// - `"chat"` (UI desktop cục bộ / LocalCli): `Principal::Owner`.
    /// - `"telegram"`, `"openai"` và mọi đường lạ: `Principal::UntrustedExternal` (không bao giờ cấp `Owner`).
    pub fn principal_for_entry_path(entry_path: &str) -> Principal {
        match entry_path {
            crate::agent::graph::turn_record::CHAT_ENTRY_PATH => Principal::Owner,
            crate::agent::graph::turn_record::TELEGRAM_ENTRY_PATH => Principal::UntrustedExternal {
                channel_id: "telegram".into(),
                sender_address: "unverified_telegram".into(),
                is_public_channel: false,
            },
            crate::agent::graph::turn_record::OPENAI_ENTRY_PATH => Principal::UntrustedExternal {
                channel_id: "openai".into(),
                sender_address: "openai_api_client".into(),
                is_public_channel: false,
            },
            other => Principal::UntrustedExternal {
                channel_id: other.to_string(),
                sender_address: "unknown".into(),
                is_public_channel: true,
            },
        }
    }

    /// N2-T4a / K276: Ánh xạ từ [`CommandPrincipal`] (lớp phân quyền lệnh IPC) sang [`Principal`]
    /// ở cấp lượt hội thoại theo nguyên tắc fail-closed:
    /// - `LocalCli`, `TauriDashboard`, `TauriWidget`, `Test` → `Principal::Owner`.
    /// - `Telegram` → `Principal::KnownContact` (chặn hoàn toàn tool chỉ dành cho chủ).
    /// - `TauriSetup` → `Principal::UntrustedExternal`.
    pub fn principal_from_command_principal(cmd_principal: CommandPrincipal) -> Principal {
        match cmd_principal {
            CommandPrincipal::LocalCli
            | CommandPrincipal::TauriDashboard
            | CommandPrincipal::TauriWidget
            | CommandPrincipal::Test => Principal::Owner,
            CommandPrincipal::Telegram => Principal::KnownContact {
                contact_id: "telegram:ipc".into(),
                display_name: "Telegram".into(),
                channel: "telegram".into(),
                identifier: "telegram_ipc".into(),
                trust_level: ContactTrustLevel::Acquaintance,
            },
            CommandPrincipal::TauriSetup => Principal::UntrustedExternal {
                channel_id: "tauri_setup".into(),
                sender_address: "setup".into(),
                is_public_channel: false,
            },
        }
    }

    /// N2-T4a / K276: Dựng chuỗi lược đồ công cụ rút gọn cho lát `p1_active_tool_schemas`
    /// sau khi lọc bằng [`Self::prune_tools`] theo `principal` của lượt.
    ///
    /// - Khi `tool_calling_enabled == false` (mặc định theo `QD-U12-GIU-TAT`): trả `None`,
    ///   giữ nguyên 100% hành vi không chèn lược đồ.
    /// - Khi `tool_calling_enabled == true`: lọc theo cấp quyền; nếu danh sách sau lọc rỗng
    ///   thì trả `None` thay vì chèn tiêu đề rỗng.
    pub fn build_compact_schema(
        tools: &[CatalogTool],
        principal: &Principal,
        tool_calling_enabled: bool,
    ) -> Option<String> {
        if !tool_calling_enabled || tools.is_empty() {
            return None;
        }
        let pruned = Self::prune_tools(tools, principal);
        if pruned.is_empty() {
            return None;
        }
        let tool_lines: Vec<String> = pruned
            .iter()
            .map(crate::llm::DynamicPromptAssembler::format_compact_tool_schema)
            .collect();
        Some(format!(
            "Available Tools (Compact Schema):\n{}",
            tool_lines.join("\n")
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_tool(name: &str) -> CatalogTool {
        CatalogTool {
            server: "native".into(),
            name: name.into(),
            description: format!("Tool {name}"),
            input_schema: json!({}),
            embed_extra: String::new(),
        }
    }

    #[test]
    fn test_dynamic_tool_pruning_by_authority_tier() {
        let tools = vec![
            make_tool("exec_powershell"),
            make_tool("delete_file"),
            make_tool("leave_message"),
            make_tool("get_weather"),
        ];

        // 1. Owner sees all tools
        let owner_tools = DynamicToolPruner::prune_tools(&tools, &Principal::Owner);
        assert_eq!(owner_tools.len(), 4);

        // 2. KnownContact cannot see Owner tools (exec_powershell, delete_file stripped)
        let contact = Principal::KnownContact {
            contact_id: "c1".into(),
            display_name: "Mom".into(),
            channel: "telegram".into(),
            identifier: "@mom".into(),
            trust_level: liva_core_types::ContactTrustLevel::Family,
        };
        let contact_tools = DynamicToolPruner::prune_tools(&tools, &contact);
        let names: Vec<_> = contact_tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["leave_message", "get_weather"]);

        // 3. Untrusted cannot see KnownContact or Owner tools (only get_weather remains)
        let untrusted = Principal::UntrustedExternal {
            channel_id: "telegram".into(),
            sender_address: "stranger_123".into(),
            is_public_channel: false,
        };
        let untrusted_tools = DynamicToolPruner::prune_tools(&tools, &untrusted);
        let untrusted_names: Vec<_> = untrusted_tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(untrusted_names, vec!["get_weather"]);
    }

    #[test]
    fn k276_build_compact_schema_loc_theo_ba_loai_principal_va_tat_khi_disabled() {
        let tools = vec![
            make_tool("write_markdown"),
            make_tool("cua_execute_som"),
            make_tool("leave_message"),
            make_tool("get_weather"),
        ];
        let contact = Principal::KnownContact {
            contact_id: "c1".into(),
            display_name: "Lan".into(),
            channel: "telegram".into(),
            identifier: "12345".into(),
            trust_level: ContactTrustLevel::Acquaintance,
        };
        let untrusted = Principal::UntrustedExternal {
            channel_id: "openai".into(),
            sender_address: "client".into(),
            is_public_channel: false,
        };

        // 1. Khi LIVA_TOOL_CALLING tắt: luôn trả None cho cả 3 loại principal.
        assert_eq!(
            DynamicToolPruner::build_compact_schema(&tools, &Principal::Owner, false),
            None
        );
        assert_eq!(
            DynamicToolPruner::build_compact_schema(&tools, &contact, false),
            None
        );
        assert_eq!(
            DynamicToolPruner::build_compact_schema(&tools, &untrusted, false),
            None
        );

        // 2. Owner thấy đủ cả 4 công cụ.
        let owner_schema = DynamicToolPruner::build_compact_schema(&tools, &Principal::Owner, true)
            .expect("owner schema");
        assert!(owner_schema.contains("write_markdown"));
        assert!(owner_schema.contains("cua_execute_som"));
        assert!(owner_schema.contains("leave_message"));
        assert!(owner_schema.contains("get_weather"));

        // 3. KnownContact chỉ thấy leave_message + get_weather, bị cắt sạch Owner tools.
        let contact_schema = DynamicToolPruner::build_compact_schema(&tools, &contact, true)
            .expect("contact schema");
        assert!(!contact_schema.contains("write_markdown"));
        assert!(!contact_schema.contains("cua_execute_som"));
        assert!(contact_schema.contains("leave_message"));
        assert!(contact_schema.contains("get_weather"));

        // 4. UntrustedExternal chỉ thấy get_weather, bị cắt cả Owner lẫn KnownContact tools.
        let untrusted_schema = DynamicToolPruner::build_compact_schema(&tools, &untrusted, true)
            .expect("untrusted schema");
        assert!(!untrusted_schema.contains("write_markdown"));
        assert!(!untrusted_schema.contains("cua_execute_som"));
        assert!(!untrusted_schema.contains("leave_message"));
        assert!(untrusted_schema.contains("get_weather"));

        // 5. Catalog chỉ chứa tool của chủ -> Untrusted nhận None (không chèn header rỗng).
        let owner_only = vec![make_tool("write_markdown"), make_tool("cua_execute_som")];
        assert_eq!(
            DynamicToolPruner::build_compact_schema(&owner_only, &untrusted, true),
            None
        );
    }

    #[test]
    fn k276_principal_mapping_fail_closed_khong_cap_owner_cho_telegram_va_openai() {
        assert_eq!(
            DynamicToolPruner::principal_for_entry_path("chat").authority_tier(),
            AuthorityTier::Owner
        );
        assert_eq!(
            DynamicToolPruner::principal_for_entry_path("telegram").authority_tier(),
            AuthorityTier::Untrusted
        );
        assert_eq!(
            DynamicToolPruner::principal_for_entry_path("openai").authority_tier(),
            AuthorityTier::Untrusted
        );
        assert_eq!(
            DynamicToolPruner::principal_for_entry_path("unknown_source").authority_tier(),
            AuthorityTier::Untrusted
        );
        assert_eq!(
            DynamicToolPruner::principal_from_command_principal(CommandPrincipal::Telegram)
                .authority_tier(),
            AuthorityTier::KnownContact
        );
        assert_eq!(
            DynamicToolPruner::principal_from_command_principal(CommandPrincipal::TauriSetup)
                .authority_tier(),
            AuthorityTier::Untrusted
        );
        assert_eq!(
            DynamicToolPruner::principal_from_command_principal(CommandPrincipal::TauriDashboard)
                .authority_tier(),
            AuthorityTier::Owner
        );
    }
}
