use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AlertLevel {
    Normal,
    Watch,
    Warning,
    Emergency,
}

impl AlertLevel {
    fn rank(self) -> u8 {
        match self {
            Self::Normal => 0,
            Self::Watch => 1,
            Self::Warning => 2,
            Self::Emergency => 3,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlarmConfig {
    pub watch: f64,
    pub warning: f64,
    pub emergency: f64,
    pub hysteresis: f64,
    pub dwell_up_minutes: i64,
    pub dwell_down_minutes: i64,
}

impl AlarmConfig {
    pub fn validate(&self) -> bool {
        self.watch.is_finite()
            && self.warning.is_finite()
            && self.emergency.is_finite()
            && self.hysteresis.is_finite()
            && self.watch < self.warning
            && self.warning < self.emergency
            && self.hysteresis >= 0.0
            && self.dwell_up_minutes >= 0
            && self.dwell_down_minutes >= 0
    }

    pub fn seed_alarm_config() -> AlarmConfig {
        AlarmConfig {
            watch: 70.5,
            warning: 71.2,
            emergency: 71.8,
            hysteresis: 0.1,
            dwell_up_minutes: 60,
            dwell_down_minutes: 180,
        }
    }

    fn threshold(&self, level: AlertLevel) -> f64 {
        match level {
            AlertLevel::Normal => f64::NEG_INFINITY,
            AlertLevel::Watch => self.watch,
            AlertLevel::Warning => self.warning,
            AlertLevel::Emergency => self.emergency,
        }
    }

    fn level_for(&self, stage: f64) -> AlertLevel {
        if stage >= self.emergency {
            AlertLevel::Emergency
        } else if stage >= self.warning {
            AlertLevel::Warning
        } else if stage >= self.watch {
            AlertLevel::Watch
        } else {
            AlertLevel::Normal
        }
    }
}

pub fn seed_alarm_config() -> AlarmConfig {
    AlarmConfig::seed_alarm_config()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlarmState {
    pub level: AlertLevel,
    pub candidate: Option<AlertLevel>,
    pub candidate_since_unix_ms: Option<i64>,
}

impl Default for AlarmState {
    fn default() -> Self {
        Self {
            level: AlertLevel::Normal,
            candidate: None,
            candidate_since_unix_ms: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evaluation {
    pub next: AlarmState,
    pub transition: Option<(AlertLevel, AlertLevel)>,
    pub stale: bool,
}

pub fn evaluate_alarm(
    state: &AlarmState,
    stage: Option<f64>,
    at_unix_ms: i64,
    config: &AlarmConfig,
) -> Result<Evaluation, &'static str> {
    if !config.validate() {
        return Err("invalid threshold or dwell configuration");
    }
    let Some(stage) = stage.filter(|value| value.is_finite()) else {
        return Ok(Evaluation {
            next: state.clone(),
            transition: None,
            stale: true,
        });
    };

    let raw = config.level_for(stage);
    let mut target = state.level;
    if raw.rank() > state.level.rank() {
        target = raw;
    } else if raw.rank() < state.level.rank()
        && state.level != AlertLevel::Normal
        && stage < config.threshold(state.level) - config.hysteresis
    {
        target = raw;
    }
    if target == state.level {
        return Ok(Evaluation {
            next: AlarmState {
                level: state.level,
                candidate: None,
                candidate_since_unix_ms: None,
            },
            transition: None,
            stale: false,
        });
    }

    let candidate_since = if state.candidate == Some(target) {
        state.candidate_since_unix_ms.unwrap_or(at_unix_ms)
    } else {
        at_unix_ms
    };
    let dwell_minutes = if target.rank() > state.level.rank() {
        config.dwell_up_minutes
    } else {
        config.dwell_down_minutes
    };
    let held_ms = at_unix_ms.saturating_sub(candidate_since);
    if held_ms < dwell_minutes.saturating_mul(60_000) {
        return Ok(Evaluation {
            next: AlarmState {
                level: state.level,
                candidate: Some(target),
                candidate_since_unix_ms: Some(candidate_since),
            },
            transition: None,
            stale: false,
        });
    }
    Ok(Evaluation {
        next: AlarmState::default_for(target),
        transition: Some((state.level, target)),
        stale: false,
    })
}

impl AlarmState {
    fn default_for(level: AlertLevel) -> Self {
        Self {
            level,
            candidate: None,
            candidate_since_unix_ms: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> AlarmConfig {
        AlarmConfig {
            watch: 2.0,
            warning: 3.0,
            emergency: 4.0,
            hysteresis: 0.2,
            dwell_up_minutes: 10,
            dwell_down_minutes: 20,
        }
    }

    #[test]
    fn escalation_requires_continuous_dwell_and_missing_data_is_stale() {
        let state = AlarmState::default();
        let first = evaluate_alarm(&state, Some(3.2), 0, &config()).unwrap();
        assert_eq!(first.transition, None);
        let second = evaluate_alarm(&first.next, Some(3.2), 600_000, &config()).unwrap();
        assert_eq!(
            second.transition,
            Some((AlertLevel::Normal, AlertLevel::Warning))
        );
        let missing = evaluate_alarm(&second.next, None, 700_000, &config()).unwrap();
        assert!(missing.stale);
        assert_eq!(missing.next.level, AlertLevel::Warning);
    }

    #[test]
    fn deescalation_uses_hysteresis() {
        let state = AlarmState {
            level: AlertLevel::Warning,
            candidate: None,
            candidate_since_unix_ms: None,
        };
        let result = evaluate_alarm(&state, Some(2.9), 0, &config()).unwrap();
        assert_eq!(result.next.level, AlertLevel::Warning);
        assert_eq!(result.next.candidate, None);
    }

    #[test]
    fn seed_thresholds_match_the_phase_zero_contract() {
        let config = seed_alarm_config();
        assert!(config.validate());
        assert_eq!(
            (
                config.watch,
                config.warning,
                config.emergency,
                config.hysteresis,
                config.dwell_up_minutes,
                config.dwell_down_minutes,
            ),
            (70.5, 71.2, 71.8, 0.1, 60, 180)
        );
    }
}

