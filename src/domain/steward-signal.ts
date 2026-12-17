/** One signal/packet identity recorded by the Steward assignment store. */
export interface StewardSignalRecord {
  identity: string;
  kind: string;
  id?: string;
  key?: string;
  revision?: string;
  target?: string;
  feedback?: {
    incorrect: number;
    outdated: number;
    insufficient: number;
    irrelevant: number;
  };
}

export interface StewardReviewedRecord extends StewardSignalRecord {
  evidence: string;
  reviewedAt: string;
}
