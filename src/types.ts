export interface Part {
  id?: number; main_category: string; sub_category: string; category: string;
  name: string; model: string; cost: number; specs: string; projects: string;
  remark: string; price_date?: string; created_at?: string; updated_at?: string;
}
export interface Project {
  id?: number; code: string; name: string; project_type: string; stage?: string;
  category?: string; specs?: string; category_specs?: string;
  tier: string; status: string; quote_date?: string; screen_size: string; resolution: string;
  refresh_rate: string; panel_type: string; platform_fee_rate: number;
  profit_rate: number; target_price?: number; financial_target_cost?: number; charter_assumptions?: string; reference_project_id?: number; image?: string; created_at?: string;
}
export interface ProjectBOM {
  id?: number; project_id: number; part_id: number; module_name: string;
  quantity: number; remark: string; part_name?: string; part_model?: string;
  part_cost?: number; price_state?: 'confirmed' | 'unknown' | 'invalid' | string; main_category?: string; sub_category?: string; category?: string;
}
export interface Module { id?: number; project_id: number; name: string; module_category?: string; description: string; created_at?: string; }
export interface ModuleItem {
  id?: number; module_id: number; part_id?: number; part_name: string;
  part_model: string; main_category: string; sub_category: string;
  cost: number; quantity: number; remark: string;
}
export interface ProductFeature { id?: number; name: string; weight: number; }
export interface ProductScore { id?: number; ref_type: string; ref_id: number; feature_id: number; score: number; }
export interface PriceHistory { id?: number; part_id: number; old_cost: number; new_cost: number; changed_at?: string; }
export interface Competitor {
  id?: number; brand: string; model: string; tier: string;
  market_price: number; bom_cost: number; platform_fee_rate: number; remark: string; created_at?: string;
}
export interface CompetitorBOM {
  id?: number; competitor_id: number; part_id?: number; part_name: string;
  part_model: string; estimated_cost: number; quantity: number; is_mapped: number;
  main_category?: string; category?: string;
}
export interface CompetitorPart {
  id?: number; main_category: string; sub_category: string; category: string;
  name: string; model: string; cost: number; specs: string; remark: string;
}
export interface CostReview {
  id?: number; project_id: number; stage: string; reviewed_cost: number;
  reviewer: string; reviewed_at?: string; remark: string;
}
  export interface ProjectCostSnapshot {
    id?: number; project_id: number; snapshot_type: string; change_reason: string;
    bom_cost: number | null; total_cost: number | null; platform_fee_rate: number; profit_rate: number;
    module_count: number; item_count: number; stage?: string; created_at?: string;
  }
export interface Measure {
  id?: number; project_id: number; main_category: string; measure: string;
  status: string; due_date: string; owner: string; remark: string; forecast_saving?: number; realized_saving?: number; realized_evidence?: string; negotiation_item_id?: number; realized_source_type?: 'quote_line' | 'bom_version' | ''; realized_source_id?: number;
}
export interface ProductionCostSaving {
  id?: number; project_id: number; project_code?: string; project_name?: string; saving_year: number;
  project_bom_id?: number; part_id?: number; part_name?: string; part_model?: string; module_name?: string;
  unit_saving: number; annual_shipments: number; annual_benefit?: number; note?: string;
  source_measure_id?: number; quantity_unit?: '件' | '台';
}
export interface DashboardStats {
  total_parts: number; total_projects: number; active_projects: number;
  total_competitors: number; avg_bom_cost: number | null; incomplete_projects?: number;
  category_distribution: { category: string; count: number }[];
  recent_parts: Part[];
}
export interface PartSupplier {
  id?: number;
  part_id: number;
  supplier_name: string;
  price: number;
  share_ratio: number;
  is_active: number;
  remark: string;
  created_at?: string;
  updated_at?: string;
}
export interface ProjectSupplier {
  id?: number;
  supplier_name: string;
  share_ratio?: number;
  is_active?: number;
  project_id?: number;
  quoted_price?: number;
}
export interface SupplierSite {
  id?: number; supplier_name: string; site_name: string; address?: string; province?: string; city?: string;
  longitude?: number; latitude?: number; contact?: string; phone?: string; is_primary?: number; remark?: string;
}

// API Provider
export interface ApiProvider {
  id?: number;
  provider_type: 'search' | 'llm';
  provider_name: string;
  api_key?: string;
  base_url?: string;
  model_name?: string;
  is_active?: boolean;
  priority?: number;
  is_preset?: boolean;
  monthly_quota_note?: string;
  registration_url?: string;
  created_at?: string;
}
