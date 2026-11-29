import {
  LinkEnvelopeSchema,
  type LinkEnvelope,
  type LinkMessageData,
  type LinkNoticeData,
  type LinkReceiptData,
  type LinkRelationData,
} from "../contracts/index.ts";

export const linkEnvelopeSchema = LinkEnvelopeSchema;

export type {
  LinkEnvelope,
  LinkMessageData,
  LinkReceiptData,
  LinkNoticeData,
  LinkRelationData,
};

export function isDeliveryLinkCategory(
  category: LinkEnvelope["category"],
): category is "message" | "report" {
  return category === "message" || category === "report";
}

export class LinkProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkProtocolError";
  }
}

export function parseLinkEnvelope(input: unknown): LinkEnvelope {
  const result = linkEnvelopeSchema.safeParse(input);
  if (!result.success) throw new LinkProtocolError("invalid_link_envelope");
  return result.data;
}
