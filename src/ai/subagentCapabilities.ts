// prepare_* may change a review draft; these capabilities only read or calculate.
export const SUBAGENT_BUSINESS_TOOLS = [
  'query_business_data', 'query_projects', 'query_project_bom', 'query_project_cost', 'query_project_skus',
  'query_project_followups', 'query_quote_versions', 'query_cost_snapshots', 'query_tender_analysis',
  'query_parts', 'query_part_suppliers', 'query_supplier_profile', 'query_modules', 'query_target_status',
  'query_competitors', 'query_competitor_bom', 'query_competitor_review_draft', 'compare_project_competitor',
  'query_quote_review_draft', 'query_sku_merge_candidates', 'query_material_insight', 'query_material_price_history',
  'query_worklog', 'now', 'calc',
] as const;
export const SUBAGENT_NATIVE_TOOLS = ['read', 'search_files', 'analyze_spreadsheet', 'result_read'] as const;
export const SUBAGENT_READ_TOOLS = [...SUBAGENT_BUSINESS_TOOLS, ...SUBAGENT_NATIVE_TOOLS];
