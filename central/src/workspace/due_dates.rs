use serde::{Deserialize, Deserializer, Serialize};
use sqlx::PgPool;

use crate::ApiError;

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum DueFilter {
    Overdue,
    Today,
    Upcoming,
    None,
}

impl DueFilter {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::Overdue => "overdue",
            Self::Today => "today",
            Self::Upcoming => "upcoming",
            Self::None => "none",
        }
    }
}

#[derive(Default)]
pub(super) enum Change {
    #[default]
    Keep,
    Set(Option<String>),
}

impl<'de> Deserialize<'de> for Change {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Option::<String>::deserialize(deserializer).map(Self::Set)
    }
}

pub(super) async fn validate(pool: &PgPool, date: Option<&str>) -> Result<(), ApiError> {
    let Some(date) = date else { return Ok(()) };
    let valid = date.len() == 10
        && date.as_bytes()[4] == b'-'
        && date.as_bytes()[7] == b'-'
        && date
            .bytes()
            .enumerate()
            .all(|(position, byte)| position == 4 || position == 7 || byte.is_ascii_digit())
        && sqlx::query_scalar::<_, bool>("SELECT pg_input_is_valid($1, 'date')")
            .bind(date)
            .fetch_one(pool)
            .await?;
    if !valid {
        return Err(ApiError::Invalid("Use a valid date in YYYY-MM-DD format."));
    }
    Ok(())
}
