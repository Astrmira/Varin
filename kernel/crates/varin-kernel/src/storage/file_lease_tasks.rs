//! Physical identity resolution never runs on the Storage owner. The existing
//! lease table and waiter queue remain the only exclusion/fairness authority.
use super::file_resource_leases::{
    canonical_lease_path, overlaps, FileLeaseRequest, FileLeaseWaiter,
};
use super::authority_store::FileAuthority;
use super::file_resources::resolve_admitted_resource;
use super::*;
use crate::model::CanonicalFileLeaseResource;
use crate::protocol_generated::KernelFileLeaseAcquireParams;

pub(crate) struct Task {
    params: KernelFileLeaseAcquireParams,
    pub cancellation: Arc<AtomicBool>,
    action: LeaseAction,
    root: FileRoot,
    authority: Arc<FileAuthority>,
    resources: Vec<FileLeaseResource>,
    expected: Option<Vec<CanonicalFileLeaseResource>>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LeaseAction {
    Acquire,
    Check,
    Wait,
}
impl LeaseAction {
    pub(crate) fn from_method(method: &str) -> Option<Self> {
        match method {
            "file.lease.acquire" => Some(Self::Acquire),
            "file.lease.check" => Some(Self::Check),
            "file.lease.wait" => Some(Self::Wait),
            _ => None,
        }
    }
    fn method(self) -> &'static str {
        match self {
            Self::Acquire => "file.lease.acquire",
            Self::Check => "file.lease.check",
            Self::Wait => "file.lease.wait",
        }
    }
    pub(crate) fn decode(method: &str, value: &Value) -> Result<Option<(Self, KernelFileLeaseAcquireParams)>, KernelError> {
        use serde::Deserialize;
        Self::from_method(method).map(|action| {
            KernelFileLeaseAcquireParams::deserialize(value).map(|params| (action, params))
                .map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
        }).transpose()
    }
}
pub(crate) struct Resolved(FileLeaseRequest);
pub(crate) struct Continuation {
    pub request_id: String,
    #[cfg(test)]
    pub grant_id: String,
    pub task: Task,
}
impl Task {
    pub(crate) fn admitted_grant(&self) -> Result<&Grant, KernelError> {
        self.authority.grant()
    }

    fn check(&self) -> Result<(), KernelError> {
        if self.cancellation.load(Ordering::Acquire) {
            Err(KernelError::Cancelled)
        } else {
            Ok(())
        }
    }
    pub(crate) fn run(&self) -> Result<Resolved, KernelError> {
        self.check()?;
        let grant = self.admitted_grant()?;
        let resolve = || -> Result<Vec<CanonicalFileLeaseResource>, KernelError> {
            self.resources
                .iter()
                .map(|resource| {
                    self.check()?;
                    let resolved =
                        resolve_admitted_resource(&self.root, &resource.path, grant, true)?;
                    Ok(CanonicalFileLeaseResource {
                        absolute: canonical_lease_path(resolved.absolute)?,
                        subtree: resource.subtree,
                    })
                })
                .collect()
        };
        let canonical = resolve()?;
        if self
            .expected
            .as_ref()
            .is_some_and(|expected| expected != &canonical)
            || resolve()? != canonical
        {
            return Err(KernelError::Authorization(
                "queued file resource identity changed".into(),
            ));
        }
        self.check()?;
        Ok(Resolved(FileLeaseRequest {
            params: self.params.clone(),
            resources: self.resources.clone(),
            canonical_resources: canonical,
        }))
    }
}
impl Storage {
    pub(crate) fn authorize_file_lease(
        &self,
        action: LeaseAction,
        params: &KernelFileLeaseAcquireParams,
        grant_id: Option<&str>,
        epoch: &str,
        host: &str,
        generation: &str,
    ) -> Result<Grant, KernelError> {
        self.authorize_subject(grant_id, epoch, host, generation, action.method(),
            &json!({"workspaceId":params.workspace_id,"rootId":params.root_id}))
            .map(|(grant, _)| grant)
    }

    pub(crate) fn check_file_lease_handoff(&self, task: &Task, grant: &Grant) -> Result<(), KernelError> {
        if grant.handoff_operation_id.is_some() {
            self.authorize_child_handoff(grant, task.action.method(),
                &json!({"workspaceId":task.params.workspace_id,"rootId":task.params.root_id}))?;
        }
        Ok(())
    }

    pub(crate) fn prepare_file_lease_task(
        &self,
        action: LeaseAction,
        params: KernelFileLeaseAcquireParams,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        let resources = Self::parse_lease_resources(&params)?;
        self.plan_file_lease(action, params, resources, self.file_authorities.retain(grant)?, cancellation)
    }

    fn plan_file_lease(
        &self,
        action: LeaseAction,
        params: KernelFileLeaseAcquireParams,
        resources: Vec<FileLeaseResource>,
        authority: Arc<FileAuthority>,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        let grant = authority.grant()?;
        let root = self.admitted_file_root(&params.root_id, grant)?;
        if root.owning_workspace_id != params.workspace_id {
            return Err(KernelError::Authorization(
                "File lease workspace differs from its original root".into(),
            ));
        }
        if resources
            .iter()
            .any(|resource| !path_allowed(grant, &resource.path))
        {
            return Err(KernelError::Authorization(
                "File lease is outside its original path scope".into(),
            ));
        }
        let task = Task {
            params,
            cancellation,
            action,
            root,
            authority,
            resources,
            expected: None,
        };
        task.check()?;
        Ok(task)
    }
    pub(crate) fn finish_file_lease_task(
        &mut self,
        request: &str,
        task: &Task,
        result: Result<Resolved, KernelError>,
        grant: &Grant,
    ) -> Result<Option<Value>, KernelError> {
        let outcome = (|| {
            task.check()?;
            let root = self.admitted_file_root(&task.root.root_id, grant)?;
            if grant.grant_id != task.admitted_grant()?.grant_id
                || root.canonical_root != task.root.canonical_root
                || root.owning_workspace_id != task.root.owning_workspace_id
                || root.execution_workspace_id != task.root.execution_workspace_id
            {
                return Err(KernelError::Authorization(
                    "File lease authority changed during resolution".into(),
                ));
            }
            let prepared = result?.0;
            if task.action == LeaseAction::Check {
                self.assert_canonical_file_lease(
                    grant,
                    &root.root_id,
                    &prepared.canonical_resources,
                    Some(&prepared.params.lease_id),
                )?;
                return Ok(Some(
                    json!({"leaseId":prepared.params.lease_id,"checked":true}),
                ));
            }
            let canonical = prepared.canonical_resources.clone();
            let lease_id = prepared.params.lease_id.clone();
            let value = self.acquire_file_lease_for(
                prepared,
                grant,
                (task.action == LeaseAction::Wait).then_some(request),
            )?;
            if task.action != LeaseAction::Wait || value["status"] == "acquired" {
                return Ok(Some(value));
            }
            if self.file_lease_waiters.iter().any(|waiter| {
                waiter.lease_id == lease_id
                    && (waiter.grant_id != grant.grant_id
                        || waiter.params.workspace_id != task.params.workspace_id
                        || waiter.params.root_id != task.params.root_id
                        || waiter.resources != task.resources
                        || waiter.canonical_resources != canonical)
            }) {
                return Err(KernelError::Authorization(
                    "queued file lease belongs to a different request".into(),
                ));
            }
            if let Some(waiter) = self
                .file_lease_waiters
                .iter_mut()
                .find(|waiter| waiter.request_id == request)
            {
                waiter.resolving = false;
            } else {
                self.file_lease_waiters.push_back(FileLeaseWaiter {
                    request_id: request.into(),
                    params: task.params.clone(),
                    resources: task.resources.clone(),
                    authority: task.authority.clone(),
                    grant_id: grant.grant_id.clone(),
                    lease_id,
                    canonical_resources: canonical,
                    cancellation: task.cancellation.clone(),
                    resolving: false,
                    worker: None,
                });
            }
            Ok(None)
        })();
        if !matches!(outcome, Ok(None)) {
            self.finish_file_lease_waiter(request);
        }
        outcome
    }
    pub(crate) fn finish_file_lease_waiter(&mut self, request: &str) {
        let before = self.file_lease_waiters.len();
        self.file_lease_waiters
            .retain(|waiter| waiter.request_id != request);
        if before != self.file_lease_waiters.len() {
            self.notify_file_lease_waiters();
        }
    }
    pub(crate) fn prepare_file_lease_waiters(
        &mut self,
        epoch: &str,
        host: &str,
        generation: &str,
    ) -> (Vec<(String, Result<Value, KernelError>)>, Vec<Continuation>) {
        let pending = std::mem::take(&mut self.file_lease_waiters);
        let (mut completed, mut tasks) = (Vec::new(), Vec::new());
        for mut waiter in pending {
            if let Some(worker) = waiter.worker.take() {
                let outcome = (|| {
                    if waiter.cancellation.load(Ordering::Acquire) { return Err(KernelError::Cancelled); }
                    let grant = waiter.authority.grant()?;
                    if grant.state != crate::model::GrantState::Active || grant.kernel_epoch != epoch
                        || grant.host_id != host || grant.host_generation != generation {
                        return Err(KernelError::Authorization("Original queued worker grant is no longer active".into()));
                    }
                    let root = self.admitted_file_root(&worker.root.root_id, grant)?;
                    if root.canonical_root != worker.root.canonical_root
                        || root.owning_workspace_id != worker.root.owning_workspace_id
                        || root.execution_workspace_id != worker.root.execution_workspace_id {
                        return Err(KernelError::Authorization("Original queued worker source changed".into()));
                    }
                    let result = self.acquire_file_lease_for(FileLeaseRequest {
                        params: waiter.params.clone(), resources: waiter.resources.clone(),
                        canonical_resources:waiter.canonical_resources.clone(),
                    }, grant, Some(&waiter.request_id))?;
                    Ok(result["status"] == "acquired")
                })();
                match outcome {
                    Ok(false) => {waiter.worker=Some(worker); self.file_lease_waiters.push_back(waiter);}
                    Ok(true) => {
                        self.retained_file_leases.insert(waiter.lease_id.clone(), super::file_resource_leases::RetainedFileLease {release_requested:true});
                        if worker.completion.try_send(Ok(())).is_err() { self.finish_retained_file_lease(&waiter.lease_id); }
                    }
                    Err(error) => {let _=worker.completion.try_send(Err(error));}
                }
                continue;
            }
            if waiter.resolving {
                self.file_lease_waiters.push_back(waiter);
                continue;
            }
            let blocked = self.file_leases.values().any(|lease| {
                waiter.canonical_resources.iter().any(|resource| {
                    lease
                        .canonical_resources
                        .iter()
                        .any(|held| overlaps(resource, held))
                })
            }) || self.file_lease_waiters.iter().any(|earlier| {
                waiter.canonical_resources.iter().any(|resource| {
                    earlier
                        .canonical_resources
                        .iter()
                        .any(|held| overlaps(resource, held))
                })
            });
            // Recheck revoked/cancelled owners even while their physical scope
            // remains blocked. A failed earlier owner must not reserve the queue.
            let prepared = if waiter.cancellation.load(Ordering::Acquire) {
                Err(KernelError::Cancelled)
            } else {
                (|| {
                    let grant = waiter.authority.grant()?;
                    if grant.kernel_epoch != epoch || grant.host_id != host || grant.host_generation != generation {
                        return Err(KernelError::Authorization("Original queued file grant is stale".into()));
                    }
                    let task = self.plan_file_lease(
                        LeaseAction::Wait,
                        waiter.params.clone(),
                        waiter.resources.clone(),
                        waiter.authority.clone(),
                        waiter.cancellation.clone(),
                    )?;
                    self.check_file_lease_handoff(&task, grant)?;
                    Ok(task)
                })()
            };
            match prepared {
                Err(error) => completed.push((waiter.request_id, Err(error))),
                Ok(_) if blocked => self.file_lease_waiters.push_back(waiter),
                Ok(mut task) => {
                    task.expected = Some(waiter.canonical_resources.clone());
                    waiter.resolving = true;
                    tasks.push(Continuation {
                        request_id: waiter.request_id.clone(),
                        #[cfg(test)]
                        grant_id: waiter.grant_id.clone(),
                        task,
                    });
                    self.file_lease_waiters.push_back(waiter);
                }
            }
        }
        (completed, tasks)
    }
}
