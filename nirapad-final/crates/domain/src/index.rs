use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Component {
    ServiceAccess,
    HazardExposure,
    EnvironmentalQuality,
    AgriculturalStability,
    UrbanEnvironment,
    ClimateVulnerability,
}

impl Component {
    pub const ALL: [Self; 6] = [
        Self::ServiceAccess,
        Self::HazardExposure,
        Self::EnvironmentalQuality,
        Self::AgriculturalStability,
        Self::UrbanEnvironment,
        Self::ClimateVulnerability,
    ];

    fn is_inverted(self) -> bool {
        matches!(self, Self::HazardExposure | Self::ClimateVulnerability)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Weights {
    version: String,
    components: BTreeMap<Component, f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexStatus {
    Complete,
    Partial,
    InsufficientData,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexResult {
    pub status: IndexStatus,
    pub value: Option<f64>,
    pub coverage: f64,
    pub present: Vec<Component>,
    pub missing: Vec<Component>,
    pub weights_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexError {
    MissingWeight(Component),
    InvalidWeight(Component),
    WeightsDoNotSumToOne,
    InvalidComponentValue(Component),
}

impl Weights {
    pub fn new(
        version: impl Into<String>,
        components: BTreeMap<Component, f64>,
    ) -> Result<Self, IndexError> {
        let weights = Self {
            version: version.into(),
            components,
        };
        weights.validate()?;
        Ok(weights)
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn validate(&self) -> Result<(), IndexError> {
        let mut total = 0.0;
        for component in Component::ALL {
            let weight = *self
                .components
                .get(&component)
                .ok_or(IndexError::MissingWeight(component))?;
            if !weight.is_finite() || weight < 0.0 {
                return Err(IndexError::InvalidWeight(component));
            }
            total += weight;
        }
        if (total - 1.0).abs() > 1e-6 {
            return Err(IndexError::WeightsDoNotSumToOne);
        }
        Ok(())
    }
}

pub fn compute_index(
    values: &BTreeMap<Component, f64>,
    weights: &Weights,
) -> Result<IndexResult, IndexError> {
    weights.validate()?;

    let mut present = Vec::new();
    let mut missing = Vec::new();
    let mut accepted = BTreeMap::new();
    for component in Component::ALL {
        match values.get(&component).copied() {
            Some(value) if value.is_finite() && (0.0..=100.0).contains(&value) => {
                present.push(component);
                accepted.insert(component, value);
            }
            Some(_) => return Err(IndexError::InvalidComponentValue(component)),
            None => missing.push(component),
        }
    }

    let coverage = present.len() as f64 / Component::ALL.len() as f64;
    if present.len() < 4 {
        return Ok(IndexResult {
            status: IndexStatus::InsufficientData,
            value: None,
            coverage: round(coverage, 2),
            present,
            missing,
            weights_version: weights.version.clone(),
        });
    }

    let mut weighted_sum = 0.0;
    for component in &present {
        let raw = accepted[component];
        let normalized = if component.is_inverted() {
            100.0 - raw
        } else {
            raw
        };
        let weight = weights.components[component];
        weighted_sum += weight * normalized;
    }

    Ok(IndexResult {
        status: if missing.is_empty() {
            IndexStatus::Complete
        } else {
            IndexStatus::Partial
        },
        value: Some(round(weighted_sum, 1)),
        coverage: round(coverage, 2),
        present,
        missing,
        weights_version: weights.version.clone(),
    })
}

fn round(value: f64, decimals: i32) -> f64 {
    let scale = 10_f64.powi(decimals);
    (value * scale).round() / scale
}

pub fn complete_weights(version: impl Into<String>) -> Weights {
    let weights = [
        (Component::ServiceAccess, 0.20),
        (Component::HazardExposure, 0.20),
        (Component::EnvironmentalQuality, 0.15),
        (Component::AgriculturalStability, 0.15),
        (Component::UrbanEnvironment, 0.15),
        (Component::ClimateVulnerability, 0.15),
    ];
    Weights::new(version, weights.into_iter().collect())
        .expect("the versioned seed weights sum to one")
}

pub fn missing_components(values: &BTreeSet<Component>) -> Vec<Component> {
    Component::ALL
        .into_iter()
        .filter(|component| !values.contains(component))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_four_components_and_reports_coverage() {
        let mut values = BTreeMap::new();
        values.insert(Component::ServiceAccess, 60.0);
        values.insert(Component::HazardExposure, 20.0);
        values.insert(Component::EnvironmentalQuality, 80.0);

        let result = compute_index(&values, &complete_weights("v1")).unwrap();
        assert_eq!(result.status, IndexStatus::InsufficientData);
        assert_eq!(result.value, None);
        assert_eq!(result.coverage, 0.5);
        assert_eq!(result.missing.len(), 3);
    }

    #[test]
    fn partial_index_preserves_missing_weight_and_inverts_hazard_components() {
        let weights = complete_weights("v1");
        let values = Component::ALL
            .into_iter()
            .take(4)
            .map(|component| {
                let value = if component == Component::HazardExposure {
                    20.0
                } else {
                    60.0
                };
                (component, value)
            })
            .collect();

        let result = compute_index(&values, &weights).unwrap();
        assert_eq!(result.status, IndexStatus::Partial);
        assert_eq!(result.value, Some(46.0));
        assert_eq!(result.coverage, 0.67);
    }

    #[test]
    fn rejects_values_outside_the_declared_domain() {
        let values = Component::ALL
            .into_iter()
            .map(|component| (component, 101.0))
            .collect();
        assert_eq!(
            compute_index(&values, &complete_weights("v1")).unwrap_err(),
            IndexError::InvalidComponentValue(Component::ServiceAccess)
        );
    }

    #[test]
    fn validated_weight_constructor_rejects_non_unit_totals() {
        let weights = Component::ALL.into_iter().map(|component| (component, 0.1)).collect();
        assert_eq!(
            Weights::new("invalid", weights).unwrap_err(),
            IndexError::WeightsDoNotSumToOne
        );
    }
}

