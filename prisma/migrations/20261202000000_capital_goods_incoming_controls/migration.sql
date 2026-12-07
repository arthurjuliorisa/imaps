-- New table only. No FK to partitioned sources or existing tracking storage.
-- Deployment must verify a separate DDL owner, application and worker roles and
-- default ACLs. No role names are inferred from conflicting bootstrap scripts.
CREATE TABLE capital_goods_incoming_controls (
  company_code integer NOT NULL,
  incoming_good_id integer NOT NULL,
  incoming_date date NOT NULL,
  wms_id varchar(100) NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by varchar(100) NOT NULL,
  updated_by varchar(100) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  lock_kind varchar(3), locked_by varchar(100), locked_at timestamptz, locked_version integer,
  stock_version integer NOT NULL DEFAULT 1 CHECK (stock_version = version),
  stock_state varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (stock_state IN ('PENDING','FAILED','COMPLETE')),
  remaining_keys jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(remaining_keys) = 'array'),
  stock_error_code varchar(100), stock_updated_at timestamptz NOT NULL DEFAULT now(),
  send_state varchar(20) NOT NULL DEFAULT 'NONE',
  claim_id uuid UNIQUE, tracking_log_id bigint UNIQUE, claimed_at timestamptz, armed_at timestamptz,
  outcome_code varchar(100), outcome_at timestamptz,
  PRIMARY KEY (company_code, incoming_good_id, incoming_date),
  UNIQUE (company_code, wms_id),
  CHECK (stock_state <> 'COMPLETE' OR remaining_keys = '[]'::jsonb),
  CHECK (((lock_kind IS NULL AND locked_by IS NULL AND locked_at IS NULL AND locked_version IS NULL)
    OR (lock_kind IN ('BZ','SEZ') AND locked_by IS NOT NULL AND locked_at IS NOT NULL AND locked_version = version)) IS TRUE),
  CHECK (((send_state = 'NONE' AND claim_id IS NULL AND tracking_log_id IS NULL AND claimed_at IS NULL AND armed_at IS NULL AND (lock_kind IS NULL OR lock_kind = 'BZ'))
    OR (send_state IN ('CLAIMED','FROZEN','PREP_FAILED') AND lock_kind = 'SEZ' AND claim_id IS NOT NULL AND tracking_log_id IS NOT NULL AND claimed_at IS NOT NULL AND armed_at IS NULL)
    OR (send_state IN ('ARMED','SUCCESS','REJECTED','UNKNOWN','REPAIR_NEEDED') AND lock_kind = 'SEZ' AND claim_id IS NOT NULL AND tracking_log_id IS NOT NULL AND claimed_at IS NOT NULL AND armed_at IS NOT NULL)) IS TRUE),
  CHECK (lock_kind IS DISTINCT FROM 'BZ' OR (company_code = 1310 AND send_state = 'NONE')),
  CHECK (lock_kind IS DISTINCT FROM 'SEZ' OR company_code IN (1370,1380))
);
REVOKE ALL ON capital_goods_incoming_controls FROM PUBLIC;
-- ACL ROLLOUT BLOCKER: after actual role/default-ACL verification, the separate
-- migration owner must grant only SELECT, INSERT, UPDATE to the application.
-- Application must not own this table; worker must have no grant. Do not enable
-- this feature until inherited/default privileges have also been verified.
