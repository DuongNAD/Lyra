//! Integration tests for Dynamic Prompt Assembly Subsystem (Feature F8).

use liva_native_core::llm::prompt::dynamic_prompt::ContextTokenBudget;
use liva_native_core::llm::prompt::dynamic_prompt::{
    DynamicPromptAssembler, PromptAssemblyError, PromptBudget, PromptSlice, SkillDefinition,
    SlicePriority,
};
use liva_native_core::llm::{CatalogTool, ChatMessage};
use serde_json::json;

#[test]
fn context_budget_minimum_and_invalid_configuration() {
    for (ctx, reserve) in [(0, 0), (4096, 0), (0, 512), (512, 512), (513, 512)] {
        assert_eq!(
            ContextTokenBudget::new(ctx, reserve),
            Err(PromptAssemblyError::InvalidConfiguration)
        );
    }
    let budget = ContextTokenBudget::new(514, 512).unwrap();
    assert_eq!(budget.max_prompt_tokens(), 1);
    assert!(budget.can_fit(0));
    assert!(budget.can_fit(1));
    assert!(!budget.can_fit(2));
}

#[test]
fn context_budget_strict_boundary() {
    let budget = ContextTokenBudget::new(4096, 512).unwrap();
    assert_eq!(budget.max_prompt_tokens(), 3583);
    assert!(budget.can_fit(3583));
    assert!(!budget.can_fit(3584));
}

#[test]
fn context_budget_overflow_boundaries() {
    let budget = ContextTokenBudget::new(usize::MAX, 512).unwrap();
    assert!(budget.can_fit(usize::MAX - 513));
    assert!(!budget.can_fit(usize::MAX - 512));
    assert!(!budget.can_fit(usize::MAX));
    assert!(ContextTokenBudget::new(usize::MAX, usize::MAX).is_err());
    assert!(ContextTokenBudget::new(usize::MAX, usize::MAX - 1).is_err());
    assert!(ContextTokenBudget::new(1, usize::MAX).is_err());
}

#[test]
fn context_budget_guard_preserves_legacy_arithmetic_for_all_boundaries() {
    use liva_native_core::llm::engine::{RESERVE_FOR_COMPLETION, check_prompt_fits};
    let counts = [
        0,
        1,
        16,
        511,
        512,
        513,
        514,
        3583,
        3584,
        4096,
        usize::MAX - 513,
        usize::MAX - 512,
        usize::MAX,
    ];
    for ctx in counts {
        for prompt in counts {
            let expected = prompt.saturating_add(RESERVE_FOR_COMPLETION) < ctx;
            assert_eq!(
                check_prompt_fits(prompt, ctx).is_ok(),
                expected,
                "prompt={prompt}, ctx={ctx}"
            );
        }
    }
}

#[test]
fn estimated_budget_constructors_never_exceed_available_context_or_overflow() {
    for ctx in [0, 1, 128, 512, 513, 514, 544, 545, 1024, 4096, usize::MAX] {
        let dialogue = PromptBudget::for_dialogue(ctx);
        assert!(dialogue.total_budget() <= ctx.saturating_sub(513));
        if ctx <= 513 {
            assert_eq!(dialogue.total_budget(), 0);
        }
        for reserve in [0, 1, 512, usize::MAX - 1, usize::MAX] {
            let estimated = PromptBudget::from_context_window(ctx, reserve);
            match ContextTokenBudget::new(ctx, reserve) {
                Ok(exact) => assert!(estimated.total_budget() <= exact.max_prompt_tokens()),
                Err(_) => assert_eq!(estimated.total_budget(), 0),
            }
        }
    }
    // Preserve the existing normal-context allocation; only floors/overflow change.
    assert_eq!(
        PromptBudget::for_dialogue(4096).total_budget(),
        4096 - 512 - 32
    );
}

// These callbacks deliberately model token costs; they are NOT a real tokenizer
// or an inference/transport E2E test. Runtime model fixtures belong to later steps.
mod exact_budget {
    use super::*;
    use liva_native_core::llm::prompt::dynamic_prompt::{BudgetedPrompt, PromptSelection};
    use std::cell::Cell;

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
        }
    }

    fn compile(messages: &[ChatMessage]) -> Result<String, String> {
        Ok(messages
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("|"))
    }

    fn assemble(
        slices: &[PromptSlice],
        selection: &PromptSelection,
        limit: usize,
    ) -> Result<BudgetedPrompt, PromptAssemblyError> {
        DynamicPromptAssembler::compile_exact_budgeted_prompt(
            slices,
            selection,
            &ContextTokenBudget::new(limit + 2, 1).unwrap(),
            compile,
            |prompt| Ok(prompt.chars().count()),
        )
    }

    #[test]
    fn validation_rejects_duplicate_unknown_empty_and_overlapping_ids_before_callbacks() {
        let valid = vec![
            slice("a", SlicePriority::P0_SystemCore, 0),
            slice("b", SlicePriority::P4_DynamicContext, 1),
        ];
        let cases = vec![
            PromptSelection {
                mandatory_ids: vec!["missing".into()],
                atomic_groups: vec![],
            },
            PromptSelection {
                mandatory_ids: vec!["a".into(), "a".into()],
                atomic_groups: vec![],
            },
            PromptSelection {
                mandatory_ids: vec![],
                atomic_groups: vec![vec![]],
            },
            PromptSelection {
                mandatory_ids: vec![],
                atomic_groups: vec![vec!["missing".into()]],
            },
            PromptSelection {
                mandatory_ids: vec![],
                atomic_groups: vec![vec!["a".into(), "a".into()]],
            },
            PromptSelection {
                mandatory_ids: vec![],
                atomic_groups: vec![vec!["a".into()], vec!["a".into(), "b".into()]],
            },
        ];
        for selection in cases {
            let result = DynamicPromptAssembler::compile_exact_budgeted_prompt(
                &valid,
                &selection,
                &ContextTokenBudget::new(100, 1).unwrap(),
                |_| panic!("invalid selection reached compiler"),
                |_| panic!("invalid selection reached tokenizer"),
            );
            assert!(matches!(
                result,
                Err(PromptAssemblyError::InvalidSelection(_))
            ));
        }
        for bad in [
            vec![valid[0].clone(), valid[0].clone()],
            vec![slice("", SlicePriority::P0_SystemCore, 0)],
        ] {
            assert!(matches!(
                assemble(&bad, &PromptSelection::default(), 20),
                Err(PromptAssemblyError::InvalidSelection(_))
            ));
        }
    }

    #[test]
    fn mandatory_and_p0_members_protect_the_whole_group() {
        let slices = vec![
            slice("a", SlicePriority::P4_DynamicContext, 0),
            slice("b", SlicePriority::P4_DynamicContext, 1),
        ];
        let selection = PromptSelection {
            mandatory_ids: vec!["a".into()],
            atomic_groups: vec![vec!["a".into(), "b".into()]],
        };
        assert!(matches!(
            assemble(&slices, &selection, 1),
            Err(PromptAssemblyError::RequiredContentTooLarge {
                required_tokens: 3,
                ..
            })
        ));
        let mut slices = slices;
        slices[0].priority = SlicePriority::P0_SystemCore;
        let selection = PromptSelection {
            mandatory_ids: vec![],
            ..selection
        };
        assert!(matches!(
            assemble(&slices, &selection, 1),
            Err(PromptAssemblyError::RequiredContentTooLarge {
                required_tokens: 3,
                ..
            })
        ));
    }

    #[test]
    fn mixed_priority_groups_and_chronological_ties_are_deterministic() {
        let slices = vec![
            slice("c", SlicePriority::P0_SystemCore, 0),
            slice("a", SlicePriority::P1_BaseCapabilities, 1),
            slice("b", SlicePriority::P4_DynamicContext, 2),
            slice("d", SlicePriority::P3_DomainSkills, 3),
            slice("e", SlicePriority::P4_DynamicContext, 4),
            slice("f", SlicePriority::P4_DynamicContext, 5),
        ];
        let selection = PromptSelection {
            mandatory_ids: vec![],
            atomic_groups: vec![vec!["a".into(), "b".into()]],
        };
        let out = assemble(&slices, &selection, 7).unwrap();
        assert_eq!(out.prompt, "c|a|b|d");
        assert_eq!(out.dropped_slice_ids, ["e", "f"]);
        let out = assemble(&slices, &selection, 5).unwrap();
        assert_eq!(out.prompt, "c|a|b");
        assert_eq!(out.dropped_slice_ids, ["d", "e", "f"]);
        let tied = vec![
            slice("x", SlicePriority::P4_DynamicContext, 2),
            slice("y", SlicePriority::P4_DynamicContext, 2),
            slice("c", SlicePriority::P0_SystemCore, 0),
        ];
        assert_eq!(
            assemble(&tied, &PromptSelection::default(), 3)
                .unwrap()
                .prompt,
            "c|y"
        );
    }

    #[test]
    fn nonmonotonic_measurement_is_repeated_and_bounded() {
        let slices = vec![
            slice("c", SlicePriority::P0_SystemCore, 0),
            slice("a", SlicePriority::P4_DynamicContext, 1),
            slice("b", SlicePriority::P4_DynamicContext, 2),
        ];
        for costs in [[100, 200, 1], [100, 200, usize::MAX]] {
            let mut calls = 0;
            let result = DynamicPromptAssembler::compile_exact_budgeted_prompt(
                &slices,
                &PromptSelection::default(),
                &ContextTokenBudget::new(10, 1).unwrap(),
                compile,
                |_| {
                    let n = costs[calls];
                    calls += 1;
                    Ok(n)
                },
            );
            assert_eq!(calls, 3);
            if costs[2] == 1 {
                let out = result.unwrap();
                assert_eq!(out.prompt, "c");
                assert_eq!(out.prompt_tokens, 1);
            } else {
                assert!(matches!(
                    result,
                    Err(PromptAssemblyError::RequiredContentTooLarge {
                        required_tokens: usize::MAX,
                        ..
                    })
                ));
            }
        }
    }

    #[test]
    fn callback_errors_are_sanitized_and_empty_prompts_never_reach_measurement() {
        let slices = vec![slice("a", SlicePriority::P0_SystemCore, 0)];
        let selection = PromptSelection::default();
        let budget = ContextTokenBudget::new(10, 1).unwrap();
        let err = DynamicPromptAssembler::compile_exact_budgeted_prompt(
            &slices,
            &selection,
            &budget,
            |_| Err("SECRET prompt/path".into()),
            |_| panic!("compiler failed"),
        )
        .unwrap_err();
        assert!(matches!(err, PromptAssemblyError::SlicingError(_)));
        assert!(!err.to_string().contains("SECRET"));
        let err = DynamicPromptAssembler::compile_exact_budgeted_prompt(
            &slices,
            &selection,
            &budget,
            compile,
            |_| Err("SECRET prompt/path".into()),
        )
        .unwrap_err();
        assert!(matches!(err, PromptAssemblyError::TokenizationError(_)));
        assert!(!err.to_string().contains("SECRET"));
        let result = DynamicPromptAssembler::compile_exact_budgeted_prompt(
            &slices,
            &selection,
            &budget,
            |_| Ok(String::new()),
            |_| panic!("empty prompt"),
        );
        assert!(matches!(result, Err(PromptAssemblyError::EmptyPrompt)));
        assert!(matches!(
            assemble(&[], &selection, 10),
            Err(PromptAssemblyError::EmptyPrompt)
        ));
        let optional = vec![slice("long", SlicePriority::P4_DynamicContext, 0)];
        assert!(matches!(
            assemble(&optional, &selection, 1),
            Err(PromptAssemblyError::EmptyPrompt)
        ));
    }

    #[test]
    fn priority_order_covers_every_optional_tier() {
        let slices = vec![
            slice("c", SlicePriority::P0_SystemCore, 0),
            slice("a", SlicePriority::P1_BaseCapabilities, 1),
            slice("b", SlicePriority::P2_ActiveTools, 2),
            slice("d", SlicePriority::P3_DomainSkills, 3),
            slice("e", SlicePriority::P4_DynamicContext, 4),
        ];
        for (limit, expected) in [(7, "c|a|b|d"), (5, "c|a|b"), (3, "c|a"), (1, "c")] {
            assert_eq!(
                assemble(&slices, &PromptSelection::default(), limit)
                    .unwrap()
                    .prompt,
                expected
            );
        }
    }

    fn slice(id: &str, priority: SlicePriority, seq: usize) -> PromptSlice {
        PromptSlice::with_tokens(id, priority, seq, message("user", id), usize::MAX)
    }

    #[test]
    fn selector_preserves_systems_current_user_suffix_and_atomic_history() {
        let messages = vec![
            message("system", "S"),
            message("user", "old"),
            message("assistant", "call"),
            message("system", "T"),
            message("tool", "result"),
            message("user", "Q"),
            message("assistant", "A"),
            message("tool", "R"),
        ];
        let (slices, selection) = DynamicPromptAssembler::select_chat_messages(&messages).unwrap();
        assert_eq!(
            selection.mandatory_ids,
            ["msg_0", "msg_3", "msg_5", "msg_6", "msg_7"]
        );
        assert_eq!(
            selection.atomic_groups,
            vec![
                vec!["msg_1", "msg_2", "msg_4"],
                vec!["msg_5", "msg_6", "msg_7"]
            ]
        );
        let out = assemble(&slices, &selection, 9).unwrap();
        assert_eq!(out.prompt, "S|T|Q|A|R");
        assert_eq!(out.prompt_tokens, 9);
        assert_eq!(out.dropped_slice_ids, ["msg_1", "msg_2", "msg_4"]);
    }

    #[test]
    fn selector_rejects_missing_user_and_orphan_prefix() {
        for messages in [vec![], vec![message("system", "S")]] {
            assert!(matches!(
                DynamicPromptAssembler::select_chat_messages(&messages),
                Err(PromptAssemblyError::EmptyPrompt)
            ));
        }
        for role in ["assistant", "tool"] {
            assert!(matches!(
                DynamicPromptAssembler::select_chat_messages(&[
                    message(role, "orphan"),
                    message("user", "Q")
                ]),
                Err(PromptAssemblyError::InvalidSelection(_))
            ));
        }
    }

    #[test]
    fn oversized_current_question_fails_instead_of_becoming_system_only() {
        let (slices, selection) = DynamicPromptAssembler::select_chat_messages(&[
            message("system", "S"),
            message("user", "too long"),
        ])
        .unwrap();
        assert!(matches!(
            assemble(&slices, &selection, 2),
            Err(PromptAssemblyError::RequiredContentTooLarge {
                required_tokens: 10,
                max_prompt_tokens: 2
            })
        ));
    }

    #[test]
    fn exact_measurement_includes_unicode_and_template_overhead_not_estimates() {
        let (mut slices, selection) = DynamicPromptAssembler::select_chat_messages(&[
            message("system", "S"),
            message("user", "cũ"),
            message("assistant", "🙂"),
            message("user", "mới"),
        ])
        .unwrap();
        for slice in &mut slices {
            slice.estimated_tokens = 0;
        }
        let calls = Cell::new(0);
        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt(
            &slices,
            &selection,
            &ContextTokenBudget::new(10, 1).unwrap(),
            |messages| Ok(format!("<{}>", compile(messages)?)),
            |prompt| {
                calls.set(calls.get() + 1);
                Ok(prompt.chars().count())
            },
        )
        .unwrap();
        assert_eq!(out.prompt, "<S|mới>");
        assert_eq!(out.prompt_tokens, 7);
        assert_eq!(calls.get(), 2);
        assert_eq!(out.dropped_slice_ids, ["msg_1", "msg_2"]);
    }
}

// ---------------------------------------------------------------------------
// TIER 1: FEATURE COVERAGE (F8)
// ---------------------------------------------------------------------------

#[test]
fn test_system_prompt_compilation() {
    let budget = PromptBudget {
        max_system_tokens: 500,
        max_tool_tokens: 200,
        reserve_response_tokens: 100,
    };

    let base = "You are LIVA AI Assistant.";
    let skills = vec![SkillDefinition {
        skill_id: "s1".into(),
        name: "smarthome".into(),
        description: "Control smart lights".into(),
        instructions: "Turn on/off IoT devices".into(),
        priority: 0.9,
        estimated_tokens: 20,
    }];

    let tools = vec![CatalogTool {
        server: "native".into(),
        name: "control_smarthome".into(),
        description: "Control home devices".into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "device": { "type": "string" },
                "action": { "type": "string" }
            },
            "required": ["device", "action"]
        }),
        embed_extra: "".into(),
    }];

    let assembled =
        DynamicPromptAssembler::assemble_prompt(base, &skills, &tools, &budget).expect("assembled");
    assert!(assembled.contains("You are LIVA AI Assistant."));
    assert!(assembled.contains("ACTIVE SKILLS"));
    assert!(assembled.contains("smarthome"));
    assert!(assembled.contains("control_smarthome"));
    assert!(assembled.contains("device*"));
}

#[test]
fn test_token_budget_bound_enforcement() {
    let budget = PromptBudget {
        max_system_tokens: 60,
        max_tool_tokens: 50,
        reserve_response_tokens: 20,
    };

    let base = "Base persona."; // ~4 tokens
    let mut skills = Vec::new();
    for i in 0..10 {
        skills.push(SkillDefinition {
            skill_id: format!("s_{i}"),
            name: format!("skill_{i}"),
            description: "desc".into(),
            instructions: "Do action step".into(),
            priority: 0.5,
            estimated_tokens: 20,
        });
    }

    let assembled =
        DynamicPromptAssembler::assemble_prompt(base, &skills, &[], &budget).expect("assembled");
    let estimated_output_tokens = assembled.len().div_ceil(4);
    assert!(
        estimated_output_tokens <= budget.max_system_tokens + 15,
        "Estimated tokens {estimated_output_tokens} must be within budget bounds"
    );
}

#[test]
fn test_priority_skill_pruning() {
    let budget = PromptBudget {
        max_system_tokens: 40,
        max_tool_tokens: 50,
        reserve_response_tokens: 10,
    };

    let base = "Base rule."; // ~3 tokens
    let skills = vec![
        SkillDefinition {
            skill_id: "s_low".into(),
            name: "low_priority".into(),
            description: "Low".into(),
            instructions: "Do secondary tasks".into(),
            priority: 0.1,
            estimated_tokens: 25,
        },
        SkillDefinition {
            skill_id: "s_high".into(),
            name: "high_priority".into(),
            description: "High".into(),
            instructions: "Critical safety rules".into(),
            priority: 0.99,
            estimated_tokens: 25,
        },
    ];

    let assembled =
        DynamicPromptAssembler::assemble_prompt(base, &skills, &[], &budget).expect("assembled");
    assert!(
        assembled.contains("high_priority"),
        "High priority skill must be included"
    );
    assert!(
        !assembled.contains("low_priority"),
        "Low priority skill must be pruned due to budget"
    );
}

#[test]
fn test_compact_tool_schema_formatting() {
    let tool = CatalogTool {
        server: "native".into(),
        name: "search_vault".into(),
        description: "Search notes in Obsidian vault".into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "top_k": { "type": "integer" }
            },
            "required": ["query"]
        }),
        embed_extra: "".into(),
    };

    let formatted = DynamicPromptAssembler::format_compact_tool_schema(&tool);
    assert!(formatted.contains("search_vault: Search notes in Obsidian vault"));
    assert!(formatted.contains("query*"));
    assert!(formatted.contains("top_k"));
}

#[test]
fn test_prompt_assembly_budget_error() {
    let budget = PromptBudget {
        max_system_tokens: 5,
        max_tool_tokens: 50,
        reserve_response_tokens: 10,
    };

    let massive_base =
        "This base prompt is excessively large and clearly exceeds the five token ceiling."
            .repeat(10);
    let res = DynamicPromptAssembler::assemble_prompt(&massive_base, &[], &[], &budget);
    assert_eq!(res.unwrap_err(), PromptAssemblyError::BudgetExceeded);
}

// ---------------------------------------------------------------------------
// TIER 2: BOUNDARY CASES & CHRONOLOGICAL INVARIANTS (F8)
// ---------------------------------------------------------------------------

#[test]
fn test_zero_token_budget() {
    let budget = PromptBudget {
        max_system_tokens: 0,
        max_tool_tokens: 50,
        reserve_response_tokens: 10,
    };

    let res = DynamicPromptAssembler::assemble_prompt("Base", &[], &[], &budget);
    assert_eq!(res.unwrap_err(), PromptAssemblyError::InvalidConfiguration);
}

#[test]
fn test_budget_exceeded_base_prompt() {
    let budget = PromptBudget {
        max_system_tokens: 5,
        max_tool_tokens: 50,
        reserve_response_tokens: 10,
    };

    let massive_base = "A".repeat(500);
    let res = DynamicPromptAssembler::assemble_prompt(&massive_base, &[], &[], &budget);
    assert_eq!(res.unwrap_err(), PromptAssemblyError::BudgetExceeded);
}

#[test]
fn test_chronological_conversation_history_preservation_under_eviction() {
    // Total budget = 120 tokens
    let budget = PromptBudget {
        max_system_tokens: 60,
        max_tool_tokens: 60,
        reserve_response_tokens: 20,
    };

    // Construct multi-turn conversation slices:
    // P0: System Core (sequence 0, 15 tokens)
    // P1: Tool Schemas (sequence 1, 20 tokens)
    // P4: History Turn 1 (sequence 2, 30 tokens) [OLDEST -> should be evicted first]
    // P4: History Turn 2 (sequence 3, 30 tokens) [OLDER -> should be evicted second]
    // P4: History Turn 3 (sequence 4, 30 tokens) [RECENT -> kept]
    // P2: Current User Turn (sequence 5, 20 tokens) [IMMEDIATE -> kept]
    let slices = vec![
        PromptSlice::with_tokens(
            "p0_core",
            SlicePriority::P0_SystemCore,
            0,
            ChatMessage {
                role: "system".into(),
                content: "You are LIVA core system.".into(),
            },
            15,
        ),
        PromptSlice::with_tokens(
            "p1_tools",
            SlicePriority::P1_BaseCapabilities,
            1,
            ChatMessage {
                role: "system".into(),
                content: "Tools: [search_vault]".into(),
            },
            20,
        ),
        PromptSlice::with_tokens(
            "p4_turn1",
            SlicePriority::P4_DynamicContext,
            2,
            ChatMessage {
                role: "user".into(),
                content: "Turn 1 question: Who are you?".into(),
            },
            30,
        ),
        PromptSlice::with_tokens(
            "p4_turn2",
            SlicePriority::P4_DynamicContext,
            3,
            ChatMessage {
                role: "assistant".into(),
                content: "Turn 2 answer: I am LIVA.".into(),
            },
            30,
        ),
        PromptSlice::with_tokens(
            "p4_turn3",
            SlicePriority::P4_DynamicContext,
            4,
            ChatMessage {
                role: "user".into(),
                content: "Turn 3 question: What can you do?".into(),
            },
            30,
        ),
        PromptSlice::with_tokens(
            "p2_current",
            SlicePriority::P2_ActiveTools,
            5,
            ChatMessage {
                role: "user".into(),
                content: "Turn 4 latest question: Search my notes for meetings.".into(),
            },
            20,
        ),
    ];

    // Total tokens of all slices = 15 + 20 + 30 + 30 + 30 + 20 = 145 tokens (exceeds 120 budget)
    // Eviction order should prune Turn 1 (30 tokens), leaving 145 - 30 = 115 tokens (fits within 120)
    let assembled_messages =
        DynamicPromptAssembler::assemble_messages(&slices, &budget).expect("assembled");

    // Verify message contents
    let contents: Vec<&str> = assembled_messages
        .iter()
        .map(|m| m.content.as_str())
        .collect();

    // Turn 1 should have been evicted
    assert!(
        !contents.contains(&"Turn 1 question: Who are you?"),
        "Oldest turn must be pruned"
    );

    // Remaining messages MUST be in strict chronological sequence (0 -> 1 -> 3 -> 4 -> 5)
    assert_eq!(contents[0], "You are LIVA core system.");
    assert_eq!(contents[1], "Tools: [search_vault]");
    assert_eq!(contents[2], "Turn 2 answer: I am LIVA.");
    assert_eq!(contents[3], "Turn 3 question: What can you do?");
    assert_eq!(
        contents[4],
        "Turn 4 latest question: Search my notes for meetings."
    );
}

#[test]
fn test_multi_slice_priority_eviction_order() {
    let budget = PromptBudget {
        max_system_tokens: 50,
        max_tool_tokens: 50,
        reserve_response_tokens: 10,
    };

    let slices = vec![
        PromptSlice::with_tokens(
            "p0",
            SlicePriority::P0_SystemCore,
            0,
            ChatMessage {
                role: "system".into(),
                content: "Core Persona".into(),
            },
            40,
        ),
        PromptSlice::with_tokens(
            "p3_memory",
            SlicePriority::P3_DomainSkills,
            1,
            ChatMessage {
                role: "system".into(),
                content: "Recalled memory".into(),
            },
            40,
        ),
        PromptSlice::with_tokens(
            "p4_history",
            SlicePriority::P4_DynamicContext,
            2,
            ChatMessage {
                role: "user".into(),
                content: "Old chat".into(),
            },
            40,
        ),
    ];

    // Total = 120 tokens, budget = 100 tokens.
    // P4 (40 tokens) should be dropped first -> remaining P0 (40) + P3 (40) = 80 tokens (fits in 100).
    let messages = DynamicPromptAssembler::assemble_messages(&slices, &budget).expect("assembled");
    let contents: Vec<&str> = messages.iter().map(|m| m.content.as_str()).collect();

    assert_eq!(contents.len(), 2);
    assert_eq!(contents[0], "Core Persona");
    assert_eq!(contents[1], "Recalled memory");
}

#[test]
fn test_compile_budgeted_prompt_end_to_end() {
    let budget = PromptBudget {
        max_system_tokens: 200,
        max_tool_tokens: 200,
        reserve_response_tokens: 50,
    };

    let slices = vec![
        PromptSlice::new(
            "sys",
            SlicePriority::P0_SystemCore,
            0,
            ChatMessage {
                role: "system".into(),
                content: "You are LIVA.".into(),
            },
        ),
        PromptSlice::new(
            "user",
            SlicePriority::P2_ActiveTools,
            1,
            ChatMessage {
                role: "user".into(),
                content: "Hello!".into(),
            },
        ),
    ];

    let compiled =
        DynamicPromptAssembler::compile_budgeted_prompt(&slices, &budget).expect("compiled");
    assert!(compiled.contains("You are LIVA."));
    assert!(compiled.contains("Hello!"));
}

#[test]
fn test_budget_chat_messages_preserves_order_and_bounds() {
    let budget = PromptBudget {
        max_system_tokens: 100,
        max_tool_tokens: 80,
        reserve_response_tokens: 20,
    };

    let mut messages = vec![
        ChatMessage {
            role: "system".into(),
            content: "You are LIVA AI Assistant.".into(),
        },
        ChatMessage {
            role: "system".into(),
            content: "Recalled Memory: User likes Rust programming.".into(),
        },
    ];

    // Add 10 conversation turns
    for i in 1..=10 {
        messages.push(ChatMessage {
            role: "user".into(),
            content: format!("User turn message number {i}"),
        });
        messages.push(ChatMessage {
            role: "assistant".into(),
            content: format!("Assistant response number {i}"),
        });
    }

    // Latest user question
    messages.push(ChatMessage {
        role: "user".into(),
        content: "What is my favorite programming language?".into(),
    });

    let budgeted = DynamicPromptAssembler::budget_chat_messages(&messages, &budget)
        .expect("budgeted messages");

    // System core must be preserved
    assert_eq!(budgeted[0].role, "system");
    assert!(budgeted[0].content.contains("You are LIVA AI Assistant."));

    // Latest user prompt must be preserved
    let last = budgeted.last().unwrap();
    assert_eq!(last.role, "user");
    assert!(last.content.contains("favorite programming language"));

    // Chronological order must be maintained for any remaining history
    let mut last_turn = 0;
    for msg in &budgeted {
        if let Some(pos) = msg.content.find("message number ") {
            let num: usize = msg.content[pos + "message number ".len()..]
                .parse()
                .unwrap_or(0);
            assert!(num >= last_turn, "Turns must appear in chronological order");
            last_turn = num;
        }
    }
}

mod km11_hysteresis_budget {
    use super::*;
    use liva_native_core::llm::prompt::dynamic_prompt::{
        BudgetedPrompt, DEFAULT_HYSTERESIS_LOW_WATER_PERCENT, HysteresisBudgetPolicy,
        PromptSelection,
    };

    fn msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
        }
    }

    fn join_compile(messages: &[ChatMessage]) -> Result<String, String> {
        Ok(messages
            .iter()
            .map(|m| format!("{}:{}", m.role, m.content))
            .collect::<Vec<_>>()
            .join("\n"))
    }

    fn char_measure(prompt: &str) -> Result<usize, String> {
        Ok(prompt.chars().count())
    }

    #[test]
    fn km11_hysteresis_policy_validation_and_defaults() {
        let budget = ContextTokenBudget::new(202, 1).unwrap(); // max_prompt_tokens = 200
        assert_eq!(budget.max_prompt_tokens(), 200);

        assert_eq!(
            HysteresisBudgetPolicy::new(&budget, 0),
            Err(PromptAssemblyError::InvalidConfiguration)
        );
        assert_eq!(
            HysteresisBudgetPolicy::new(&budget, 201),
            Err(PromptAssemblyError::InvalidConfiguration)
        );
        assert_eq!(
            HysteresisBudgetPolicy::from_percent(&budget, 0),
            Err(PromptAssemblyError::InvalidConfiguration)
        );
        assert_eq!(
            HysteresisBudgetPolicy::from_percent(&budget, 101),
            Err(PromptAssemblyError::InvalidConfiguration)
        );

        let default_policy = HysteresisBudgetPolicy::for_budget(&budget);
        assert_eq!(
            default_policy.low_water_tokens(),
            200 * DEFAULT_HYSTERESIS_LOW_WATER_PERCENT / 100
        );
        assert_eq!(
            default_policy.trim_priority_floor(),
            SlicePriority::P4_DynamicContext
        );
        assert_eq!(
            default_policy.with_trim_priority_floor(SlicePriority::P0_SystemCore),
            Err(PromptAssemblyError::InvalidConfiguration)
        );

        // Chặn policy sinh từ budget lớn đem dùng cho budget nhỏ hơn
        let small_budget = ContextTokenBudget::new(52, 1).unwrap(); // max = 50
        let slices = vec![PromptSlice::new(
            "sys",
            SlicePriority::P0_SystemCore,
            0,
            msg("system", "ok"),
        )];
        let err = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &PromptSelection::default(),
            &small_budget,
            &default_policy,
            join_compile,
            char_measure,
        )
        .unwrap_err();
        assert_eq!(err, PromptAssemblyError::InvalidConfiguration);
    }

    #[test]
    fn km11_no_eviction_inside_hysteresis_band_between_low_water_and_max() {
        // max = 100, low_water = 60. Prompt có tổng 85 ký tự nằm trong (60, 100] -> KHÔNG cắt lát nào!
        let budget = ContextTokenBudget::new(102, 1).unwrap();
        let policy = HysteresisBudgetPolicy::new(&budget, 60).unwrap();
        let messages = vec![
            msg("system", "SYS_CORE_0123456789"),
            msg("user", "u1_0123456789"),
            msg("assistant", "a1_0123456789"),
            msg("user", "u2_0123456789"),
        ];
        let (slices, selection) = DynamicPromptAssembler::select_chat_messages(&messages).unwrap();
        let full_len = char_measure(&join_compile(&messages).unwrap()).unwrap();
        assert!(
            full_len > 60 && full_len <= 100,
            "full_len={full_len} phải nằm trong dải trễ (60, 100]"
        );

        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &selection,
            &budget,
            &policy,
            join_compile,
            char_measure,
        )
        .unwrap();
        assert!(
            out.dropped_slice_ids.is_empty(),
            "nằm trong trần max_prompt_tokens thì tuyệt đối không cắt dù > low_water"
        );
        assert_eq!(out.prompt_tokens, full_len);
    }

    #[test]
    fn km11_overflow_evicts_in_step_down_to_low_water_not_just_below_max() {
        // Khi vượt trần max = 160, cắt bậc lùi xuống <= low_water = 100 (thay vì dừng ở ~145).
        let budget = ContextTokenBudget::new(162, 1).unwrap();
        let policy = HysteresisBudgetPolicy::new(&budget, 100).unwrap();

        let mut messages = vec![msg("system", "SYS")];
        for i in 1..=6 {
            messages.push(msg("user", &format!("u{i}_xxxxxxx")));
            messages.push(msg("assistant", &format!("a{i}_xxxxxxx")));
        }
        messages.push(msg("user", "latest_question"));

        let (slices, selection) = DynamicPromptAssembler::select_chat_messages(&messages).unwrap();

        let greedy = DynamicPromptAssembler::compile_exact_budgeted_prompt(
            &slices,
            &selection,
            &budget,
            join_compile,
            char_measure,
        )
        .unwrap();
        let stepped = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &selection,
            &budget,
            &policy,
            join_compile,
            char_measure,
        )
        .unwrap();

        assert!(greedy.prompt_tokens <= 160);
        assert!(
            greedy.prompt_tokens > 100,
            "greedy dừng ngay sát trần ({})",
            greedy.prompt_tokens
        );
        assert!(
            stepped.prompt_tokens <= 100,
            "hysteresis phải cắt lùi xuống <= low_water=100, thực tế {}",
            stepped.prompt_tokens
        );
        assert!(stepped.dropped_slice_ids.len() > greedy.dropped_slice_ids.len());
        // Giữ nguyên ranh giới lượt nguyên tử: số lát bị cắt của các lượt user+assistant luôn chẵn
        assert_eq!(stepped.dropped_slice_ids.len() % 2, 0);
        assert!(stepped.prompt.contains("system:SYS"));
        assert!(stepped.prompt.contains("user:latest_question"));
    }

    #[test]
    fn km11_multi_turn_hysteresis_dramatically_reduces_kv_prefix_resets() {
        // Mô phỏng 18 lượt hội thoại liên tục ở trạng thái đầy bộ nhớ:
        // Mỗi lượt, lấy lịch sử còn lại sau bước cắt của lượt trước + gắn thêm câu trả lời & câu hỏi mới.
        // So sánh số lần đổi tin đầu (mất tiền tố KV cache) giữa cắt từng lát vs cắt bậc hysteresis!
        let budget = ContextTokenBudget::new(222, 1).unwrap(); // max = 220
        let policy = HysteresisBudgetPolicy::from_percent(&budget, 60).unwrap(); // low_water = 132

        fn simulate(
            budget: &ContextTokenBudget,
            policy: Option<&HysteresisBudgetPolicy>,
        ) -> (usize, usize) {
            let mut history: Vec<ChatMessage> = vec![msg("system", "PERSONA_LYRA_CORE")];
            let mut prev_first_user: Option<String> = None;
            let mut prefix_resets = 0usize;
            let mut total_turns = 0usize;

            for turn in 1..=18 {
                history.push(msg("user", &format!("cau_hoi_{turn:02}_abcde")));
                let (slices, selection) =
                    DynamicPromptAssembler::select_chat_messages(&history).unwrap();
                let res: BudgetedPrompt = match policy {
                    Some(p) => {
                        DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
                            &slices,
                            &selection,
                            budget,
                            p,
                            join_compile,
                            char_measure,
                        )
                        .unwrap()
                    }
                    None => DynamicPromptAssembler::compile_exact_budgeted_prompt(
                        &slices,
                        &selection,
                        budget,
                        join_compile,
                        char_measure,
                    )
                    .unwrap(),
                };
                assert!(res.prompt_tokens <= budget.max_prompt_tokens());

                // Đồng bộ lại history theo đúng lát giữ lại (không bỏ sót lượt bị cắt)
                let dropped: std::collections::HashSet<&str> =
                    res.dropped_slice_ids.iter().map(String::as_str).collect();
                history = slices
                    .into_iter()
                    .filter(|s| !dropped.contains(s.id.as_str()))
                    .map(|s| s.message)
                    .collect();

                let first_user = history
                    .iter()
                    .find(|m| m.role == "user")
                    .map(|m| m.content.clone());
                if let Some(prev) = &prev_first_user
                    && first_user.as_ref() != Some(prev)
                {
                    prefix_resets += 1;
                }
                prev_first_user = first_user;

                history.push(msg("assistant", &format!("tra_loi_{turn:02}_abcde")));
                total_turns += 1;
            }
            (prefix_resets, total_turns)
        }

        let (greedy_resets, turns_g) = simulate(&budget, None);
        let (hyst_resets, turns_h) = simulate(&budget, Some(&policy));
        assert_eq!(turns_g, 18);
        assert_eq!(turns_h, 18);
        assert!(
            greedy_resets >= 10,
            "không hysteresis phải trôi tiền tố hầu như mỗi lượt sau khi đầy (thực tế {greedy_resets})"
        );
        assert!(
            hyst_resets * 2 <= greedy_resets,
            "hysteresis phải giảm ít nhất 50% số lần phá tiền tố KV: hyst={hyst_resets} vs greedy={greedy_resets}"
        );
    }

    #[test]
    fn km11_hysteresis_never_evicts_p1_to_p3_once_prompt_fits_max_budget() {
        // P0 (20) + P2 tools (55) = 75 > low_water (60) nhưng <= max (100).
        // Thêm P4 history (40) -> tổng 115 > max (100).
        // Sau khi cắt hết P4 còn 75 <= 100: KHÔNG ĐƯỢC cắt P2 tools chỉ để cố đạt 60!
        let budget = ContextTokenBudget::new(102, 1).unwrap(); // max = 100
        let policy = HysteresisBudgetPolicy::new(&budget, 60).unwrap();

        let slices = vec![
            PromptSlice::new(
                "sys",
                SlicePriority::P0_SystemCore,
                0,
                msg("system", "0123456789012"),
            ),
            PromptSlice::new(
                "tools",
                SlicePriority::P2_ActiveTools,
                1,
                msg("system", &"T".repeat(48)),
            ),
            PromptSlice::new(
                "hist1",
                SlicePriority::P4_DynamicContext,
                2,
                msg("user", &"H".repeat(35)),
            ),
            PromptSlice::new(
                "latest",
                SlicePriority::P0_SystemCore,
                3,
                msg("user", "now"),
            ),
        ];

        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &PromptSelection::default(),
            &budget,
            &policy,
            join_compile,
            char_measure,
        )
        .unwrap();
        assert!(out.prompt_tokens <= 100);
        assert!(out.prompt_tokens > 60);
        assert_eq!(out.dropped_slice_ids, vec!["hist1".to_string()]);
        assert!(
            out.prompt.contains(&"T".repeat(48)),
            "P2_ActiveTools phải được bảo toàn khi prompt đã lọt trần max_prompt_tokens"
        );
    }

    #[test]
    fn km11_mandatory_above_low_water_but_within_max_succeeds_cleanly() {
        // Phần bắt buộc P0 = 75 > low_water = 50 nhưng <= max = 90; cắt hết P4 phải trả Ok(75).
        let budget = ContextTokenBudget::new(92, 1).unwrap(); // max = 90
        let policy = HysteresisBudgetPolicy::new(&budget, 50).unwrap();

        let slices = vec![
            PromptSlice::new(
                "sys",
                SlicePriority::P0_SystemCore,
                0,
                msg("system", &"S".repeat(65)),
            ),
            PromptSlice::new(
                "hist",
                SlicePriority::P4_DynamicContext,
                1,
                msg("user", &"H".repeat(30)),
            ),
        ];

        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &PromptSelection::default(),
            &budget,
            &policy,
            join_compile,
            char_measure,
        )
        .unwrap();
        assert_eq!(out.dropped_slice_ids, vec!["hist".to_string()]);
        assert!(out.prompt_tokens > 50 && out.prompt_tokens <= 90);
    }

    #[test]
    fn km11_nonmonotonic_tokenizer_falls_back_to_last_valid_fitting_candidate() {
        // Đo token phi đơn điệu: Pass 0 = 120 (>100), Pass 1 (bỏ h1) = 85 (lọt 100, >60),
        // Pass 2 (bỏ h2 để cố xuống <=60) lại vọt lên 105 (>100) và hết lát -> phải trả lại ứng viên 85 hợp lệ!
        let budget = ContextTokenBudget::new(102, 1).unwrap(); // max = 100
        let policy = HysteresisBudgetPolicy::new(&budget, 60).unwrap();
        let slices = vec![
            PromptSlice::new("sys", SlicePriority::P0_SystemCore, 0, msg("system", "S")),
            PromptSlice::new("h1", SlicePriority::P4_DynamicContext, 1, msg("user", "1")),
            PromptSlice::new("h2", SlicePriority::P4_DynamicContext, 2, msg("user", "2")),
        ];
        let costs = [120usize, 85, 105];
        let mut step = 0usize;
        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &PromptSelection::default(),
            &budget,
            &policy,
            join_compile,
            |_| {
                let c = costs[step];
                step += 1;
                Ok(c)
            },
        )
        .unwrap();
        assert_eq!(step, 3);
        assert_eq!(out.prompt_tokens, 85);
        assert_eq!(out.dropped_slice_ids, vec!["h1".to_string()]);
    }

    #[test]
    fn k245_zero_p0_step_down_cutting_all_slices_returns_best_fitting_instead_of_empty() {
        // Ca biên K245 (lưu ý Dell ở verdicts/KM11-*_dell.md):
        // Caller truyền 0 lát P0 (toàn bộ là P4 tuỳ chọn, mandatory_ids rỗng).
        // Ban đầu h1+h2 vượt max_prompt_tokens (=100); bỏ h1 thì còn h2 = 60 token (> low_water=40, <= 100);
        // bước hạ bậc cắt nốt h2 khiến messages rỗng -> PHẢI trả best_fitting (h2), KHÔNG trả EmptyPrompt.
        let budget = ContextTokenBudget::new(102, 1).unwrap(); // max = 100
        let policy = HysteresisBudgetPolicy::new(&budget, 40).unwrap();
        let slices = vec![
            PromptSlice::new(
                "h1",
                SlicePriority::P4_DynamicContext,
                0,
                msg("user", &"A".repeat(60)),
            ),
            PromptSlice::new(
                "h2",
                SlicePriority::P4_DynamicContext,
                1,
                msg("user", &"B".repeat(55)),
            ),
        ];

        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &PromptSelection::default(),
            &budget,
            &policy,
            join_compile,
            char_measure,
        )
        .expect("0 lát P0 sau khi cắt bậc hết vẫn phải trả về best_fitting lọt max_prompt_tokens");
        assert!(
            out.prompt_tokens > 40 && out.prompt_tokens <= 100,
            "prompt_tokens={} phải nằm trong (low_water=40, max=100]",
            out.prompt_tokens
        );
        assert_eq!(out.dropped_slice_ids, vec!["h1".to_string()]);
        assert!(out.prompt.contains(&"B".repeat(55)));
    }

    #[test]
    fn k245_zero_p0_empty_compiled_prompt_after_step_down_falls_back_to_best_fitting() {
        // Biến thể biên: sau bước hạ bậc vẫn còn 1 lát tuỳ chọn nhưng compile() trả chuỗi rỗng ""
        // -> phải lùi về best_fitting trước đó thay vì trả EmptyPrompt; đồng thời ca không có
        // ứng viên nào lọt trần vẫn phải trả EmptyPrompt như cũ.
        let budget = ContextTokenBudget::new(102, 1).unwrap(); // max = 100
        let policy = HysteresisBudgetPolicy::new(&budget, 40).unwrap();
        let slices = vec![
            PromptSlice::new(
                "h1",
                SlicePriority::P4_DynamicContext,
                0,
                msg("user", &"A".repeat(70)),
            ),
            PromptSlice::new(
                "h2",
                SlicePriority::P4_DynamicContext,
                1,
                msg("user", &"B".repeat(55)),
            ),
            PromptSlice::new("h3", SlicePriority::P4_DynamicContext, 2, msg("user", "")),
        ];

        let compile_empty_when_only_h3 = |msgs: &[ChatMessage]| -> Result<String, String> {
            if msgs.len() == 1 && msgs[0].content.is_empty() {
                return Ok(String::new());
            }
            join_compile(msgs)
        };

        let out = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices,
            &PromptSelection::default(),
            &budget,
            &policy,
            compile_empty_when_only_h3,
            char_measure,
        )
        .expect("khi bước hạ bậc tạo prompt rỗng vẫn phải trả best_fitting hợp lệ");
        assert_eq!(out.dropped_slice_ids, vec!["h1".to_string()]);
        assert!(out.prompt_tokens <= 100);
        assert!(out.prompt.contains(&"B".repeat(55)));

        // Kiểm ngược: nếu mọi lát đều vượt trần (chưa từng có best_fitting) thì vẫn trả EmptyPrompt.
        let tiny_budget = ContextTokenBudget::new(12, 1).unwrap(); // max = 10
        let tiny_policy = HysteresisBudgetPolicy::new(&tiny_budget, 5).unwrap();
        let err = DynamicPromptAssembler::compile_exact_budgeted_prompt_with_hysteresis(
            &slices[..2],
            &PromptSelection::default(),
            &tiny_budget,
            &tiny_policy,
            join_compile,
            char_measure,
        )
        .expect_err("không có ứng viên nào lọt trần thì phải vẫn trả EmptyPrompt");
        assert!(matches!(err, PromptAssemblyError::EmptyPrompt));
    }
}
