import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Network from "expo-network";

const CACHE_PREFIX = "lecturelens:notes-cache:";
const QUEUE_PREFIX = "lecturelens:pending-notes:";

let syncInProgress = false;

function cacheKey(userId, lectureId) {
  return `${CACHE_PREFIX}${userId}:${lectureId}`;
}

function queueKey(userId) {
  return `${QUEUE_PREFIX}${userId}`;
}

function createClientUuid() {
  return `note-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

async function readJson(key, fallback) {
  try {
    const value = await AsyncStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch (error) {
    console.error("[Offline Notes] Failed to read storage:", error);
    return fallback;
  }
}

async function writeJson(key, value) {
  await AsyncStorage.setItem(key, JSON.stringify(value));
}

function getResponseNote(response) {
  if (!response) return null;

  if (response.note) return response.note;
  if (response.data?.note) return response.data.note;

  if (response.id) return response;

  return null;
}

export async function getCachedNotes(userId, lectureId) {
  if (!userId || !lectureId) return [];

  return readJson(cacheKey(userId, lectureId), []);
}

export async function cacheNotes(userId, lectureId, notes) {
  if (!userId || !lectureId || !Array.isArray(notes)) return;

  await writeJson(cacheKey(userId, lectureId), notes);
}

export async function getPendingNotes(userId) {
  if (!userId) return [];

  return readJson(queueKey(userId), []);
}

async function savePendingNotes(userId, notes) {
  await writeJson(queueKey(userId), notes);
}

export async function saveOfflineNote(userId, lectureId, noteData) {
  if (!userId || !lectureId) {
    throw new Error("A signed-in user and lecture are required.");
  }

  const clientUuid = noteData.client_uuid || createClientUuid();
  const now = new Date().toISOString();

  const localNote = {
    id: `local:${clientUuid}`,
    client_uuid: clientUuid,
    lecture_id: String(lectureId),
    title: noteData.title || "",
    content: noteData.content || "",
    created_at: noteData.created_at || now,
    updated_at: now,
    is_local: true,
    pending_sync: true,
  };

  const pending = await getPendingNotes(userId);
  const existingIndex = pending.findIndex(
    (note) => note.client_uuid === clientUuid
  );

  if (existingIndex >= 0) {
    pending[existingIndex] = localNote;
  } else {
    pending.push(localNote);
  }

  await savePendingNotes(userId, pending);

  const cached = await getCachedNotes(userId, lectureId);
  const updatedCache = [
    localNote,
    ...cached.filter(
      (note) => note.client_uuid !== clientUuid
    ),
  ];

  await cacheNotes(userId, lectureId, updatedCache);

  return localNote;
}

export async function updatePendingOfflineNote(
  userId,
  lectureId,
  clientUuid,
  noteData
) {
  const pending = await getPendingNotes(userId);
  const index = pending.findIndex(
    (note) => note.client_uuid === clientUuid
  );

  if (index < 0) {
    return false;
  }

  const updatedNote = {
    ...pending[index],
    title: noteData.title,
    content: noteData.content,
    updated_at: new Date().toISOString(),
    pending_sync: true,
  };

  pending[index] = updatedNote;
  await savePendingNotes(userId, pending);

  const cached = await getCachedNotes(userId, lectureId);
  const updatedCache = cached.map((note) =>
    note.client_uuid === clientUuid ? updatedNote : note
  );

  await cacheNotes(userId, lectureId, updatedCache);

  return true;
}

export async function deletePendingOfflineNote(
  userId,
  lectureId,
  clientUuid
) {
  const pending = await getPendingNotes(userId);
  const updatedPending = pending.filter(
    (note) => note.client_uuid !== clientUuid
  );

  await savePendingNotes(userId, updatedPending);

  const cached = await getCachedNotes(userId, lectureId);
  const updatedCache = cached.filter(
    (note) => note.client_uuid !== clientUuid
  );

  await cacheNotes(userId, lectureId, updatedCache);
}

export async function syncPendingNotes(userId, api) {
  if (!userId || !api || syncInProgress) {
    return { synced: 0, remaining: 0 };
  }

  syncInProgress = true;

  try {
    const network = await Network.getNetworkStateAsync();

    if (
      network.isConnected !== true ||
      network.isInternetReachable === false
    ) {
      const pending = await getPendingNotes(userId);
      return { synced: 0, remaining: pending.length };
    }

    let pending = await getPendingNotes(userId);
    let synced = 0;

    for (const localNote of [...pending]) {
      try {
        const response = await api.createNote(
          localNote.lecture_id,
          {
            title: localNote.title,
            content: localNote.content,
            client_uuid: localNote.client_uuid,
          }
        );

        const serverNote = getResponseNote(response);

        if (!serverNote) {
          throw new Error("The server did not return the saved note.");
        }

        const savedNote = {
          ...serverNote,
          client_uuid:
            serverNote.client_uuid || localNote.client_uuid,
          lecture_id:
            serverNote.lecture_id || localNote.lecture_id,
          is_local: false,
          pending_sync: false,
        };

        const cached = await getCachedNotes(
          userId,
          localNote.lecture_id
        );

        const updatedCache = [
          savedNote,
          ...cached.filter(
            (note) =>
              note.client_uuid !== localNote.client_uuid &&
              String(note.id) !== String(savedNote.id)
          ),
        ];

        await cacheNotes(
          userId,
          localNote.lecture_id,
          updatedCache
        );

        pending = pending.filter(
          (note) => note.client_uuid !== localNote.client_uuid
        );

        await savePendingNotes(userId, pending);
        synced += 1;
      } catch (error) {
        console.warn(
          "[Offline Notes] Note sync will retry:",
          error?.message || error
        );
      }
    }

    return {
      synced,
      remaining: pending.length,
    };
  } catch (error) {
    console.warn(
      "[Offline Notes] Synchronization failed:",
      error?.message || error
    );

    const pending = await getPendingNotes(userId);
    return { synced: 0, remaining: pending.length };
  } finally {
    syncInProgress = false;
  }
}

export async function mergeNotesWithPending(
  userId,
  lectureId,
  serverNotes = []
) {
  const pending = await getPendingNotes(userId);

  const lecturePending = pending.filter(
    (note) => String(note.lecture_id) === String(lectureId)
  );

  const pendingIds = new Set(
    lecturePending.map((note) => note.client_uuid)
  );

  const server = Array.isArray(serverNotes) ? serverNotes : [];

  return [
    ...lecturePending,
    ...server.filter(
      (note) => !pendingIds.has(note.client_uuid)
    ),
  ];
}
