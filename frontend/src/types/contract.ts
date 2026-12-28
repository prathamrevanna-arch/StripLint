// Single source of truth: re-export every contract type directly from the generated schema file.
export type * from '@shared-schemas'

export type AppView = 'landing' | 'workspace'
export type FixtureKey = 'cg' | 'cgj' | 'beg' | 'cg-photo-triage'
export type WorkspaceStep = 'acquire' | 'confirm' | 'audit' | 'compare' | 'verify'
export type StageMode = 'svg' | 'split' | '3d'

export interface RevisionDerivePayload {
  revision: import('@shared-schemas').SourceRevision
  instances: import('@shared-schemas').Instance[]
  instance_id: string
  new_raw?: string | null
  observation_state?: import('@shared-schemas').ObservationState | null
  review_state?: import('@shared-schemas').ReviewState
  reviewer?: string
  note?: string
}

export interface RevisionDeriveResponse {
  revision: import('@shared-schemas').SourceRevision
  instances: import('@shared-schemas').Instance[]
  revision_digest: string
  invalidated: boolean
}
