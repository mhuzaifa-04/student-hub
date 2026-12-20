
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { createClient } from "npm:@supabase/supabase-js@2";

import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  HeadObjectCommand,
  GetObjectCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "npm:@aws-sdk/client-s3";

import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner";

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const PART_SIZE = 16 * 1024 * 1024;
const MAX_FILE_SIZE = 5 * 1024 * 1024 * 1024;
const PLAYBACK_URL_EXPIRY = 900;

const s3Client = new S3Client({
  endpoint: Deno.env.get("B2_ENDPOINT")!,
  region: Deno.env.get("B2_REGION")!,
  credentials: {
    accessKeyId: Deno.env.get("B2_KEY_ID")!,
    secretAccessKey: Deno.env.get("B2_APPLICATION_KEY")!,
  },
  forcePathStyle: true,
});

const B2_BUCKET = Deno.env.get("B2_BUCKET")!;

// Supabase privileged client for server-side upload-session
// and recording metadata operations.
const secretKeys = JSON.parse(
  Deno.env.get("SUPABASE_SECRET_KEYS")!,
);

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  secretKeys["default"],
);

// --------------------------------------------------
// RESPONSE HELPER
// --------------------------------------------------

function jsonResponse(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: corsHeaders,
  });
}

// --------------------------------------------------
// 1. CREATE MULTIPART UPLOAD
// --------------------------------------------------

async function createMultipartUpload(
  fileName: string,
  mimeType: string,
) {
  const fileId = crypto.randomUUID();

  const safeFileName = fileName.replace(
    /[^a-zA-Z0-9._-]/g,
    "_",
  );

  const filePath = `audio/${fileId}/${safeFileName}`;

  const command = new CreateMultipartUploadCommand({
    Bucket: B2_BUCKET,
    Key: filePath,
    ContentType: mimeType,
  });

  const result = await s3Client.send(command);

  if (!result.UploadId) {
    throw new Error("Failed to create multipart upload");
  }

  return {
    filePath,
    uploadId: result.UploadId,
  };
}

// --------------------------------------------------
// 2. GENERATE SIGNED PART UPLOAD URL
// --------------------------------------------------

async function createPartUploadUrl(
  filePath: string,
  uploadId: string,
  partNumber: number,
) {
  const command = new UploadPartCommand({
    Bucket: B2_BUCKET,
    Key: filePath,
    UploadId: uploadId,
    PartNumber: partNumber,
  });

  const uploadUrl = await getSignedUrl(
    s3Client,
    command,
    { expiresIn: PLAYBACK_URL_EXPIRY },
  );

  return {
    partNumber,
    uploadUrl,
  };
}

// --------------------------------------------------
// 3. COMPLETE MULTIPART UPLOAD
// --------------------------------------------------

async function completeMultipartUpload(
  filePath: string,
  uploadId: string,
  parts: { ETag: string; PartNumber: number }[],
) {
  const command = new CompleteMultipartUploadCommand({
    Bucket: B2_BUCKET,
    Key: filePath,
    UploadId: uploadId,
    MultipartUpload: {
      Parts: parts.map((part) => ({
        ETag: part.ETag,
        PartNumber: part.PartNumber,
      })),
    },
  });

  const result = await s3Client.send(command);

  return {
    success: true,
    filePath,
    eTag: result.ETag,
  };
}

// --------------------------------------------------
// 4. ABORT MULTIPART UPLOAD
// --------------------------------------------------

async function abortMultipartUpload(
  filePath: string,
  uploadId: string,
) {
  const command = new AbortMultipartUploadCommand({
    Bucket: B2_BUCKET,
    Key: filePath,
    UploadId: uploadId,
  });

  await s3Client.send(command);

  return {
    success: true,
    message: "Multipart upload aborted successfully",
  };
}

// --------------------------------------------------
// MAIN EDGE FUNCTION
// --------------------------------------------------

Deno.serve(async (req: Request) => {
  // Handle browser CORS preflight.
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed" },
      405,
    );
  }

  try {
    // ------------------------------------------------
    // AUTHENTICATE USER
    // ------------------------------------------------

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const authHeader = req.headers.get("Authorization");

    if (!authHeader) {
      return jsonResponse(
        { error: "Authentication required" },
        401,
      );
    }

    const supabase = createClient(
      supabaseUrl,
      supabaseAnonKey,
      {
        global: {
          headers: {
            Authorization: authHeader,
          },
        },
      },
    );

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return jsonResponse(
        { error: "Invalid session" },
        401,
      );
    }

    // Parse body once, before checking any action.
    let body: any;

    try {
      body = await req.json();
    } catch {
      return jsonResponse(
        { error: "Invalid JSON request" },
        400,
      );
    }

    const action = body.action;

    // ------------------------------------------------
    // 5. PLAYBACK ACTION
    // Available to authenticated users.
    // ------------------------------------------------

    if (action === "playback") {
      const { recordingId } = body;

      if (
        typeof recordingId !== "string" ||
        !recordingId.trim()
      ) {
        return jsonResponse(
          { error: "Recording ID is required" },
          400,
        );
      }

      // RLS on audio_recordings applies to this query.
      const { data: recording, error: recordingError } =
        await supabase
          .from("audio_recordings")
          .select("id, title, file_path, mime_type")
          .eq("id", recordingId)
          .single();

      if (recordingError || !recording) {
        return jsonResponse(
          { error: "Recording not found or access denied" },
          404,
        );
      }

      const command = new GetObjectCommand({
        Bucket: B2_BUCKET,
        Key: recording.file_path,
        ResponseContentType: recording.mime_type,
        ResponseContentDisposition: "inline",
      });

      const playbackUrl = await getSignedUrl(
        s3Client,
        command,
        {
          expiresIn: PLAYBACK_URL_EXPIRY,
        },
      );

      return jsonResponse({
        success: true,
        playbackUrl,
        title: recording.title,
      });
    }

    // ------------------------------------------------
    // VERIFY ADMIN FOR ALL UPLOAD ACTIONS
    // ------------------------------------------------

    const {
      data: profile,
      error: profileError,
    } = await supabase
      .from("PROFILES")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError) {
      console.error(
        "Profile lookup failed:",
        profileError.message,
      );

      return jsonResponse(
        { error: "Unable to verify user role" },
        500,
      );
    }

    const isAdmin = profile?.role === "ADMIN";

    if (!isAdmin) {
      return jsonResponse(
        { error: "Admin access required" },
        403,
      );
    }

    // ------------------------------------------------
    // 6. CREATE ACTION
    // ------------------------------------------------

    if (action === "create") {
      const {
        title,
        fileName,
        mimeType,
        fileSize,
        description,
        category,
      } = body;

      if (
        typeof title !== "string" ||
        !title.trim() ||
        typeof fileName !== "string" ||
        !fileName.trim() ||
        typeof mimeType !== "string" ||
        !mimeType.startsWith("audio/") ||
        !Number.isSafeInteger(fileSize) ||
        fileSize <= 0 ||
        fileSize > MAX_FILE_SIZE ||
        (description != null &&
          typeof description !== "string") ||
        (category != null &&
          typeof category !== "string")
      ) {
        return jsonResponse(
          { error: "Invalid audio upload details" },
          400,
        );
      }

      const { filePath, uploadId } =
        await createMultipartUpload(fileName, mimeType);

      const {
        data: session,
        error: sessionError,
      } = await supabaseAdmin
        .from("audio_upload_sessions")
        .insert({
          uploaded_by: user.id,
          file_path: filePath,
          upload_id: uploadId,
          file_name: fileName,
          mime_type: mimeType,
          file_size: fileSize,
          title: title.trim(),
          description: description ?? null,
          category: category ?? null,
        })
        .select("id")
        .single();

      if (sessionError) {
        console.error(
          "Session creation failed:",
          sessionError.message,
        );

        try {
          await abortMultipartUpload(filePath, uploadId);
        } catch (abortError) {
          console.error(
            "Cleanup after session failure failed:",
            abortError,
          );
        }

        return jsonResponse(
          { error: "Unable to create upload session" },
          500,
        );
      }

      return jsonResponse({
        success: true,
        sessionId: session.id,
        message: "Upload session created successfully",
      });
    }

    // ------------------------------------------------
    // 7. SIGN-PART ACTION
    // ------------------------------------------------

    if (action === "sign-part") {
      const { sessionId, partNumber } = body;

      if (
        typeof sessionId !== "string" ||
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > 10000
      ) {
        return jsonResponse(
          { error: "Invalid session ID or part number" },
          400,
        );
      }

      const {
        data: session,
        error: sessionError,
      } = await supabaseAdmin
        .from("audio_upload_sessions")
        .select("id, file_path, upload_id, file_size, status")
        .eq("id", sessionId)
        .eq("uploaded_by", user.id)
        .maybeSingle();

      if (sessionError || !session) {
        return jsonResponse(
          { error: "Upload session not found" },
          404,
        );
      }

      if (session.status !== "initiated") {
        return jsonResponse(
          { error: "Upload session is not active" },
          400,
        );
      }

      const totalParts = Math.ceil(
        session.file_size / PART_SIZE,
      );

      if (
        totalParts < 1 ||
        totalParts > 10000 ||
        partNumber > totalParts
      ) {
        return jsonResponse(
          { error: "Part number exceeds expected upload size" },
          400,
        );
      }

      const result = await createPartUploadUrl(
        session.file_path,
        session.upload_id,
        partNumber,
      );

      return jsonResponse({
        success: true,
        ...result,
      });
    }

    // ------------------------------------------------
    // 8. COMPLETE ACTION
    // ------------------------------------------------

    if (action === "complete") {
      const { sessionId, parts } = body;

      if (
        typeof sessionId !== "string" ||
        !Array.isArray(parts) ||
        parts.length === 0
      ) {
        return jsonResponse(
          { error: "Invalid completion details" },
          400,
        );
      }

      const {
        data: session,
        error: sessionError,
      } = await supabaseAdmin
        .from("audio_upload_sessions")
        .select("*")
        .eq("id", sessionId)
        .eq("uploaded_by", user.id)
        .maybeSingle();

      if (sessionError || !session) {
        return jsonResponse(
          { error: "Upload session not found" },
          404,
        );
      }

      // Idempotent retry after successful completion.
      if (session.status === "completed") {
        const { data: existing, error: existingError } =
          await supabaseAdmin
            .from("audio_recordings")
            .select("id")
            .eq("file_path", session.file_path)
            .maybeSingle();

        if (existingError || !existing) {
          return jsonResponse(
            { error: "Completed recording metadata was not found" },
            500,
          );
        }

        return jsonResponse({
          success: true,
          recordingId: existing.id,
          message: "Upload already completed",
        });
      }

      if (
        session.status !== "initiated" &&
        session.status !== "b2_completed"
      ) {
        return jsonResponse(
          { error: "Upload session is not active" },
          400,
        );
      }

      const expectedParts = Math.ceil(
        session.file_size / PART_SIZE,
      );

      if (
        expectedParts < 1 ||
        expectedParts > 10000 ||
        parts.length !== expectedParts
      ) {
        return jsonResponse(
          { error: "Invalid or incomplete upload parts" },
          400,
        );
      }

      const validParts = parts.every(
        (part: any) =>
          Number.isInteger(part.PartNumber) &&
          part.PartNumber >= 1 &&
          part.PartNumber <= expectedParts &&
          typeof part.ETag === "string" &&
          part.ETag.length > 0,
      );

      const uniquePartNumbers = new Set(
        parts.map((part: any) => part.PartNumber),
      );

      if (
        !validParts ||
        uniquePartNumbers.size !== expectedParts
      ) {
        return jsonResponse(
          { error: "Invalid or duplicate upload parts" },
          400,
        );
      }

      const sortedParts = [...parts].sort(
        (a: any, b: any) =>
          a.PartNumber - b.PartNumber,
      );

      // Check if B2 completion succeeded previously.
      let b2Completed = session.status === "b2_completed";

      if (!b2Completed) {
        try {
          const headResult = await s3Client.send(
            new HeadObjectCommand({
              Bucket: B2_BUCKET,
              Key: session.file_path,
            }),
          );

          if (headResult.ContentLength !== session.file_size) {
            return jsonResponse(
              { error: "Existing B2 object size does not match upload session" },
              409,
            );
          }

          b2Completed = true;
        } catch (error) {
          const statusCode =
            (error as any)?.$metadata?.httpStatusCode;

          if (statusCode !== 404) {
            throw error;
          }
        }
      }

      // Verify uploaded parts before completing B2.
      if (!b2Completed) {
        const uploadedPartsResult = await s3Client.send(
          new ListPartsCommand({
            Bucket: B2_BUCKET,
            Key: session.file_path,
            UploadId: session.upload_id,
            MaxParts: 1000,
          }),
        );

        const actualParts =
          uploadedPartsResult.Parts ?? [];

        if (actualParts.length !== expectedParts) {
          return jsonResponse(
            { error: "Backblaze reports incomplete parts" },
            400,
          );
        }

        const actualPartsMap = new Map(
          actualParts.map((part) => [
            part.PartNumber,
            part,
          ]),
        );

        for (const submittedPart of sortedParts) {
          const actualPart = actualPartsMap.get(
            submittedPart.PartNumber,
          );

          const expectedSize =
            submittedPart.PartNumber < expectedParts
              ? PART_SIZE
              : session.file_size -
                PART_SIZE * (expectedParts - 1);

          if (
            !actualPart ||
            actualPart.ETag !== submittedPart.ETag ||
            actualPart.Size !== expectedSize
          ) {
            return jsonResponse(
              { error: "Uploaded part verification failed" },
              400,
            );
          }
        }

        await completeMultipartUpload(
          session.file_path,
          session.upload_id,
          sortedParts,
        );

        b2Completed = true;
      }

      // Save B2 completion state for safe retries.
      if (
        b2Completed &&
        session.status === "initiated"
      ) {
        const { error: statusError } =
          await supabaseAdmin
            .from("audio_upload_sessions")
            .update({ status: "b2_completed" })
            .eq("id", session.id);

        if (statusError) {
          console.error(
            "B2 completion status update failed:",
            statusError.message,
          );

          return jsonResponse(
            { error: "File completed; retry metadata finalization" },
            500,
          );
        }
      }

      // Save recording metadata.
      const {
        data: recording,
        error: recordingError,
      } = await supabaseAdmin
        .from("audio_recordings")
        .upsert(
          {
            title: session.title,
            description: session.description,
            category: session.category,
            file_name: session.file_name,
            file_path: session.file_path,
            file_size: session.file_size,
            mime_type: session.mime_type,
            uploaded_by: user.id,
            visibility: "private",
          },
          { onConflict: "file_path" },
        )
        .select("id")
        .single();

      if (recordingError) {
        console.error(
          "Recording metadata error:",
          recordingError.message,
        );

        return jsonResponse(
          {
            error: "Audio stored; metadata finalization can be retried",
            sessionId: session.id,
          },
          500,
        );
      }

      // Mark upload session completed.
      const { error: updateError } =
        await supabaseAdmin
          .from("audio_upload_sessions")
          .update({ status: "completed" })
          .eq("id", session.id);

      if (updateError) {
        console.error(
          "Final session update failed:",
          updateError.message,
        );

        return jsonResponse(
          {
            success: true,
            recordingId: recording.id,
            warning: "Recording saved, but session status update failed",
          },
          200,
        );
      }

      return jsonResponse({
        success: true,
        recordingId: recording.id,
        message: "Audio uploaded successfully",
      });
    }

    // ------------------------------------------------
    // 9. ABORT ACTION
    // ------------------------------------------------

    if (action === "abort") {
      const { sessionId } = body;

      if (typeof sessionId !== "string") {
        return jsonResponse(
          { error: "Invalid session ID" },
          400,
        );
      }

      const {
        data: session,
        error: sessionError,
      } = await supabaseAdmin
        .from("audio_upload_sessions")
        .select("id, file_path, upload_id, status")
        .eq("id", sessionId)
        .eq("uploaded_by", user.id)
        .maybeSingle();

      if (sessionError || !session) {
        return jsonResponse(
          { error: "Upload session not found" },
          404,
        );
      }

      if (session.status !== "initiated") {
        return jsonResponse(
          { error: "Upload session is not active" },
          400,
        );
      }

      await abortMultipartUpload(
        session.file_path,
        session.upload_id,
      );

      const { error: updateError } =
        await supabaseAdmin
          .from("audio_upload_sessions")
          .update({ status: "aborted" })
          .eq("id", session.id);

      if (updateError) {
        console.error(
          "Session update failed:",
          updateError.message,
        );

        return jsonResponse(
          { error: "Upload aborted but session update failed" },
          500,
        );
      }

      return jsonResponse({
        success: true,
        message: "Upload cancelled successfully",
      });
    }

    // ------------------------------------------------
    // UNKNOWN ACTION
    // ------------------------------------------------

    return jsonResponse(
      { error: "Invalid or unsupported action" },
      400,
    );

  } catch (error) {
    console.error("Audio manager error:", error);

    return jsonResponse(
      { error: "Internal server error" },
      500,
    );
  }
});
