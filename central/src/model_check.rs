use serde::Deserialize;

use crate::ApiError;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Outcome {
    Passed,
    Failed,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    Configuration,
    Credentials,
    AccessDenied,
    RateLimited,
    Unavailable,
    InvalidResponse,
}

impl Outcome {
    pub(crate) fn report(
        self,
        reason: Option<Reason>,
    ) -> Result<(&'static str, Option<&'static str>), ApiError> {
        let reason = reason.map(|reason| match reason {
            Reason::Configuration => "configuration",
            Reason::Credentials => "credentials",
            Reason::AccessDenied => "access_denied",
            Reason::RateLimited => "rate_limited",
            Reason::Unavailable => "unavailable",
            Reason::InvalidResponse => "invalid_response",
        });
        match (self, reason) {
            (Self::Passed, None) => Ok(("passed", None)),
            (Self::Passed, Some(_)) => Err(ApiError::Invalid(
                "a passed model check cannot have a failure reason",
            )),
            (Self::Failed, reason) => Ok(("failed", reason)),
        }
    }
}
