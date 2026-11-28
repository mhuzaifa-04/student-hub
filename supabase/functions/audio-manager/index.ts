
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { createClient } from "npm:@supabase/supabase-js@2";

import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "npm:@aws-sdk/client-s3";

import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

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

const secretKeys = JSON.parse(
  Deno.env.get("SUPABASE_SECRET_KEYS")!,
);

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  secretKeys["default"],
);

// 1. Create multipart upload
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

// 2. Generate part upload URL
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
    { expiresIn: 900 },
  );

  return {
    partNumber,
    uploadUrl,
  };
}

// 3. Complete multipart upload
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

// 4. Abort multipart upload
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

// Main Edge Function
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  const jsonResponse = (data: unknown, status = 200) =>
    Response.json(data, {
      status,
      headers: corsHeaders,
    });

  try {
    // Authenticate user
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

    // Verify admin role
    const { data: profile, error: profileError } =
      await supabase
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

    // Read requested action
    const body = await req.json();
    const action = body.action;

    // CREATE ACTION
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
        fileSize <= 0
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

        await abortMultipartUpload(filePath, uploadId);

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


    // SIGN-PART ACTION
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

      const { data: session, error: sessionError } =
        await supabaseAdmin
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

      const partSize = 16 * 1024 * 1024;
      const totalParts = Math.ceil(
        session.file_size / partSize,
      );

      if (partNumber > totalParts) {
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


    // COMPLETE ACTION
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

      const { data: session, error: sessionError } =
        await supabaseAdmin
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

      if (session.status !== "initiated") {
        return jsonResponse(
          { error: "Upload session is not active" },
          400,
        );
      }

      const partSize = 16 * 1024 * 1024;
      const expectedParts = Math.ceil(
        session.file_size / partSize,
      );

      if (parts.length !== expectedParts) {
        return jsonResponse(
          { error: "Uploaded parts are incomplete" },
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

      // Complete upload in Backblaze B2
      await completeMultipartUpload(
        session.file_path,
        session.upload_id,
        sortedParts,
      );

      // Save recording metadata
      const { data: recording, error: recordingError } =
        await supabaseAdmin
          .from("audio_recordings")
          .insert({
            title: session.title,
            description: session.description,
            category: session.category,
            file_name: session.file_name,
            file_path: session.file_path,
            file_size: session.file_size,
            mime_type: session.mime_type,
            uploaded_by: user.id,
            visibility: "private",
          })
          .select("id")
          .single();

      if (recordingError) {
        console.error(
          "Recording metadata error:",
          recordingError.message,
        );

        return jsonResponse(
          {
            error: "File uploaded but metadata saving failed",
            sessionId: session.id,
          },
          500,
        );
      }

      // Mark session as completed
      const { error: updateError } =
        await supabaseAdmin
          .from("audio_upload_sessions")
          .update({ status: "completed" })
          .eq("id", session.id);

      if (updateError) {
        console.error(
          "Session update failed:",
          updateError.message,
        );
      }

      return jsonResponse({
        success: true,
        recordingId: recording.id,
        message: "Audio uploaded successfully",
      });
    }


    if (action === "abort") {
      const { sessionId } = body;

      if (typeof sessionId !== "string") {
        return jsonResponse(
          { error: "Invalid session ID" },
          400,
        );
      }

      const { data: session, error: sessionError } =
        await supabaseAdmin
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


    // FALLBACK FOR UNKNOWN ACTIONS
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
