/**
 * Shapes of the Flagsmith Admin API objects we use. Only the fields Relay
 * reads are typed; every shape was checked against a live self-hosted
 * Flagsmith (v2.295) and its source (api/experimentation/*.py).
 */

export interface Feature {
  id: number;
  name: string;
  type: 'STANDARD' | 'MULTIVARIATE';
  default_enabled: boolean;
  initial_value: string | null;
  multivariate_options: MultivariateOption[];
}

export interface MultivariateOption {
  id: number;
  key: string | null;
  type: 'unicode' | 'int' | 'bool';
  string_value: string | null;
  default_percentage_allocation: number;
}

export interface FeatureState {
  id: number;
  feature: number;
  enabled: boolean;
  feature_state_value: string | number | boolean | null;
  multivariate_feature_state_values: { id: number; multivariate_feature_option: number; percentage_allocation: number }[];
}

export interface WarehouseConnection {
  id: number;
  warehouse_type: 'flagsmith' | 'clickhouse' | 'databricks' | 'postgres' | 'snowflake';
  status: string;
  name: string;
  config: { source?: string } | null;
}

export type MetricAggregation = 'occurrence' | 'count' | 'sum' | 'mean';
export type MetricDirection = 'up' | 'down' | 'informational';
export type ExpectedDirection = 'increase' | 'decrease' | 'not_increase' | 'not_decrease';

export interface Metric {
  id: number;
  name: string;
  aggregation: MetricAggregation;
  direction: MetricDirection;
  definition: { version: 1; event: string };
}

export type ExperimentStatus = 'created' | 'running' | 'paused' | 'completed';
/** What the flag serves after `complete`: control, one variant to everyone, or flag off. */
export type RolloutDecision = 'control' | 'variant' | 'disable';

export interface ExperimentRollout {
  enabled: boolean;
  rollout_percentage: number; // share of identities enrolled
  feature_state_value: { type: 'string'; value: string }; // control's value
  multivariate_feature_state_values: { multivariate_feature_option: number; percentage_allocation: number }[];
}

export interface Experiment {
  id: number;
  name: string;
  hypothesis: string;
  status: ExperimentStatus;
  started_at: string | null;
  ended_at: string | null;
  rollout_decision: RolloutDecision | null;
  rollout_variant: number | null;
  experiment_rollout?: ExperimentRollout;
}

/** Inference for one variant vs control (Bayesian; computed by Flagsmith). */
export interface Inference {
  lift: number; // relative change vs control, 0.12 = +12%
  ci_low: number; // 95% credible interval on lift
  ci_high: number;
  chance_to_win: number; // 0..1, probability the variant is BETTER (already flipped for "down" metrics)
}

export interface VariantStats {
  n: number; // identities
  sum: number; // conversions for occurrence metrics
  sum_squares: number;
}

export interface ResultsPayload {
  srm_p_value: number | null;
  metrics: {
    metric_id: number;
    variants: Record<string, VariantStats>;
    inference: Record<string, Inference | null>; // null until enough data (50 ids / 5 conversions per variant)
  }[];
}

export interface ExperimentResults {
  as_of: string | null;
  last_error_at: string | null;
  refresh_requested_at: string | null;
  payload: ResultsPayload | null;
  is_final: boolean;
}

export interface Paginated<T> {
  count: number;
  next: string | null;
  results: T[];
}
