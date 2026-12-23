//! Turn-Level Principal Identification and Provenance (Feature F21).

pub use liva_core_types::{AuthorityTier, ContactTrustLevel, Principal};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrincipalProvenance {
    pub principal: Principal,
    pub authenticated_at: u64,
    pub channel_token_or_sig: Option<String>,
    pub client_process_pid: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn principal_provenance_json_round_trip_for_owner_and_device() {
        let owner_prov = PrincipalProvenance {
            principal: Principal::Owner,
            authenticated_at: 1_735_000_000,
            channel_token_or_sig: None,
            client_process_pid: Some(4242),
        };
        let encoded = serde_json::to_string(&owner_prov).expect("serialize owner provenance");
        let decoded: PrincipalProvenance =
            serde_json::from_str(&encoded).expect("deserialize owner provenance");
        assert_eq!(decoded.principal, Principal::Owner);
        assert_eq!(decoded.principal.authority_tier(), AuthorityTier::Owner);
        assert!(decoded.principal.is_owner());
        assert_eq!(decoded.authenticated_at, 1_735_000_000);
        assert_eq!(decoded.channel_token_or_sig, None);
        assert_eq!(decoded.client_process_pid, Some(4242));

        let device_prov = PrincipalProvenance {
            principal: Principal::OwnerDevice {
                device_id: "cup-pi5-01".to_string(),
                device_name: "Lyra Cup".to_string(),
                public_key_fingerprint: "abc123".to_string(),
            },
            authenticated_at: 1_735_000_123,
            channel_token_or_sig: Some("sig-ed25519".to_string()),
            client_process_pid: None,
        };
        let cloned = device_prov.clone();
        let encoded_dev = serde_json::to_string(&cloned).expect("serialize device provenance");
        let decoded_dev: PrincipalProvenance =
            serde_json::from_str(&encoded_dev).expect("deserialize device provenance");
        assert_eq!(decoded_dev.principal, device_prov.principal);
        assert_eq!(
            decoded_dev.principal.authority_tier(),
            AuthorityTier::OwnerDevice
        );
        assert!(decoded_dev.principal.is_owner());
        assert_eq!(
            decoded_dev.channel_token_or_sig.as_deref(),
            Some("sig-ed25519")
        );
        assert_eq!(decoded_dev.client_process_pid, None);
    }

    #[test]
    fn principal_provenance_preserves_contact_untrusted_and_nested_skill_tiers() {
        let contact = PrincipalProvenance {
            principal: Principal::KnownContact {
                contact_id: "c-1".to_string(),
                display_name: "An".to_string(),
                channel: "telegram".to_string(),
                identifier: "@an".to_string(),
                trust_level: ContactTrustLevel::Family,
            },
            authenticated_at: 100,
            channel_token_or_sig: None,
            client_process_pid: None,
        };
        assert_eq!(
            contact.principal.authority_tier(),
            AuthorityTier::KnownContact
        );
        assert!(!contact.principal.is_owner());

        let external = Principal::UntrustedExternal {
            channel_id: "tg-99".to_string(),
            sender_address: "stranger".to_string(),
            is_public_channel: true,
        };
        assert_eq!(external.authority_tier(), AuthorityTier::Untrusted);

        let nested_skill = PrincipalProvenance {
            principal: Principal::Skill {
                skill_id: "daily-brief".to_string(),
                parent_principal: Box::new(external),
            },
            authenticated_at: 200,
            channel_token_or_sig: None,
            client_process_pid: None,
        };
        let round_trip: PrincipalProvenance =
            serde_json::from_str(&serde_json::to_string(&nested_skill).unwrap()).unwrap();
        assert_eq!(
            round_trip.principal.authority_tier(),
            AuthorityTier::Untrusted,
            "Skill must inherit parent principal authority tier without escalation"
        );
    }
}
