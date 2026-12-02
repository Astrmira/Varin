// Each case is a module so Cargo links one test executable for this domain.
#[path = "../fixtures/mod.rs"]
mod fixtures;

mod attention_review;
mod child_dispatch_review;
mod child_host_delegation_review;
mod child_mcp_derivation_review;
mod child_profiles_review;
mod collaboration_prefix_review;
mod computer_control_review;
mod computer_request_review;
mod context_composition_review;
mod context_job_review;
mod delegated_continuation_review;
mod external_child_dependencies_review;
mod external_conversation_reuse;
mod external_effect_recovery;
mod external_message_references_review;
mod family_capacity_review;
mod family_history_review;
mod initial_context_review;
mod memory_delivery_review;
mod passive_messages_review;
mod policy_child_review;
mod policy_control_review;
mod policy_model_jobs_review;
mod policy_read_graph_review;
mod policy_switch_review;
mod source_inheritance_review;
