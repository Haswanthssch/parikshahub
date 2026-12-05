import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/** Files (photos, admit cards, sheet images) live in S3-compatible object storage, not the database. */
export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** The object's bytes, or undefined if it does not exist. */
  get(key: string): Promise<Buffer | undefined>;
}

export async function createObjectStore(o: { endpoint?: string; bucket?: string } = {}): Promise<ObjectStore> {
  const bucket = o.bucket ?? process.env.S3_BUCKET ?? "parikshahub";
  const s3 = new S3Client({
    // Fail instead of hanging forever when object storage is slow or down.
    requestHandler: { requestTimeout: 15_000, connectionTimeout: 3_000 },
    endpoint: o.endpoint ?? process.env.S3_ENDPOINT ?? "http://localhost:8333",
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? "ph", secretAccessKey: process.env.S3_SECRET_KEY ?? "ph" },
  });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    try { await s3.send(new CreateBucketCommand({ Bucket: bucket })); } catch (err) {
      // Usually "created concurrently by another service"; if storage is down, say so now rather than at first use.
      console.error(JSON.stringify({ level: 40, msg: "object store bucket check failed", err: String(err) }));
    }
  }
  return {
    async put(key, body, contentType) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
    },
    async get(key) {
      try {
        const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await r.Body!.transformToByteArray());
      } catch (err) {
        if ((err as { name?: string }).name === "NoSuchKey") return undefined;
        throw err;
      }
    },
  };
}
