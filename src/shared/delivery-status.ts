import {
  CollaborationDeliveryStatusValues,
  type CollaborationDeliveryStatus,
} from "../contracts/index.ts";

export const COLLABORATION_DELIVERY_STATUSES =
  CollaborationDeliveryStatusValues;

export type { CollaborationDeliveryStatus };

export interface CollaborationDeliveryState {
  status: CollaborationDeliveryStatus;
  deliveredAt?: string;
  failureReason?: string;
}

export function isCollaborationDeliveryStatus(
  value: unknown,
): value is CollaborationDeliveryStatus {
  return (
    typeof value === "string" &&
    (COLLABORATION_DELIVERY_STATUSES as readonly string[]).includes(value)
  );
}
