// Each case is a module so Cargo links one test executable for this domain.
#[path = "../fixtures/mod.rs"]
mod fixtures;

mod anthropic_subscription_review;
mod batch_preparation_review;
mod bot_conversation_reads;
mod bot_suspension_recovery;
mod composition_resolution;
mod conversation_organization;
mod credential_broker;
mod decision_inference;
mod deferred_script_review;
mod event_arrangements_review;
mod followup_continuation;
mod goal_lifecycle;
mod history_fork_review;
mod host_job_review;
mod live_source_catalog_review;
mod mcp_sampling_goals;
mod message_request_review;
mod model_session_configuration;
mod navigation_review;
mod nested_invocation_review;
mod permission_review;
mod prepared_request_recovery;
mod process_wait_review;
mod request_budget_review;
mod resource_admission_review;
mod resource_checkpoint_review;
mod run_driver_review;
