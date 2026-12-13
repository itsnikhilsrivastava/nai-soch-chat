import { query, mutation } from "./_generated/server";

// --- MESSAGES ---
export const getMessages = query({
  handler: async (ctx, args) => {
    const messages = await ctx.db.query("messages")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .collect();
    return Promise.all(
      messages.map(async (msg) => {
        let fileUrl = null;
        if (msg.storageId) {
          fileUrl = await ctx.storage.getUrl(msg.storageId);
        }
        return { ...msg, fileUrl };
      })
    );
  },
});

export const generateUploadUrl = mutation(async (ctx) => {
  return await ctx.storage.generateUploadUrl();
});

export const sendMessage = mutation({
  handler: async (ctx, args) => {
    await ctx.db.insert("messages", {
      roomId: args.roomId,
      text: args.text,
      sender: args.sender,
      senderMobile: args.senderMobile || "",
      timestamp: Date.now(),
      storageId: args.storageId,
      fileType: args.fileType,
      isRead: false,
      limit: args.limit,
    });
  },
});

export const markMessagesRead = mutation({
  handler: async (ctx, args) => {
    const unreadMessages = await ctx.db.query("messages")
      .filter((q) =>
        q.and(
          q.eq(q.field("roomId"), args.roomId),
          q.neq(q.field("sender"), args.user),
          q.neq(q.field("isRead"), true)
        )
      )
      .collect();

    for (const msg of unreadMessages) {
      await ctx.db.patch(msg._id, { isRead: true });
    }
  },
});

export const checkRoomExists = query({
  handler: async (ctx, args) => {
    const messages = await ctx.db.query("messages")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .collect();

    if (messages.length === 0) return { exists: false };

    const sysMsg = messages.find((m) => m.sender === "System" && m.limit !== undefined);
    const limit = sysMsg ? sysMsg.limit : 0;

    const presence = await ctx.db.query("presence")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .collect();

    const uniqueUsers = Array.from(new Set(presence.map((p) => p.user)));
    return { exists: true, limit: limit, joinedUsers: uniqueUsers };
  },
});

export const getActiveRooms = query({
  handler: async (ctx) => {
    const messages = await ctx.db.query("messages").order("desc").collect();
    const users = await ctx.db.query("users").collect();
    const userMap = {};
    for (const u of users) {
      userMap[u.mobile] = u.name;
    }

    const rooms = {};
    for (const msg of messages) {
      if (!rooms[msg.roomId]) {
        let label = msg.roomId;
        if (msg.roomId.startsWith("admin_")) {
          const mob = msg.roomId.replace("admin_", "");
          label = userMap[mob] ? `${userMap[mob]} (${mob})` : `User: ${mob}`;
        } else if (msg.roomId.startsWith("dm_")) {
          const parts = msg.roomId.split("_");
          const n1 = userMap[parts[1]] || parts[1];
          const n2 = userMap[parts[2]] || parts[2];
          label = `${n1} ↔ ${n2}`;
        }

        rooms[msg.roomId] = {
          roomId: msg.roomId,
          displayLabel: label,
          lastMessage: msg.text || (msg.fileType ? "📷 Media File" : "New message"),
          timestamp: msg.timestamp,
        };
      }
    }
    return Object.values(rooms).sort((a, b) => b.timestamp - a.timestamp);
  },
});

export const deleteRoom = mutation({
  handler: async (ctx, args) => {
    const messages = await ctx.db.query("messages")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .collect();
    for (const msg of messages) {
      await ctx.db.delete(msg._id);
    }

    const presences = await ctx.db.query("presence")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .collect();
    for (const p of presences) {
      await ctx.db.delete(p._id);
    }
  },
});

// --- PRESENCE & TYPING ---
export const updatePresence = mutation({
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("presence")
      .filter((q) =>
        q.and(
          q.eq(q.field("roomId"), args.roomId),
          q.eq(q.field("user"), args.user)
        )
      )
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        updatedAt: Date.now(),
        isTyping: args.isTyping !== undefined ? args.isTyping : existing.isTyping,
        isOnline: args.isOnline !== undefined ? args.isOnline : existing.isOnline,
      });
    } else {
      await ctx.db.insert("presence", {
        roomId: args.roomId,
        user: args.user,
        updatedAt: Date.now(),
        isTyping: args.isTyping || false,
        isOnline: args.isOnline !== undefined ? args.isOnline : true,
      });
    }
  },
});

export const getPresence = query({
  handler: async (ctx, args) => {
    const cutoff = Date.now() - 20000;
    return await ctx.db.query("presence")
      .filter((q) =>
        q.and(
          q.eq(q.field("roomId"), args.roomId),
          q.eq(q.field("isOnline"), true),
          q.gte(q.field("updatedAt"), cutoff)
        )
      )
      .collect();
  },
});

// --- USER ACCOUNTS (MOBILE + PIN) ---
export const registerUser = mutation({
  handler: async (ctx, args) => {
    const cleanMobile = String(args.mobile || "").replace(/\D/g, "");
    const cleanName = String(args.name || "").trim();
    const cleanPin = String(args.pin || "").trim();

    if (cleanMobile.length < 10) {
      return { success: false, error: "Please enter a valid mobile number (at least 10 digits)." };
    }
    if (cleanPin.length < 4) {
      return { success: false, error: "PIN must be at least 4 digits." };
    }

    const existing = await ctx.db.query("users")
      .filter((q) => q.eq(q.field("mobile"), cleanMobile))
      .first();

    if (existing) {
      return { success: false, error: "Mobile number is already registered. Please login with your PIN." };
    }

    const finalName = cleanName || cleanMobile;
    await ctx.db.insert("users", {
      name: finalName,
      mobile: cleanMobile,
      pin: cleanPin,
      createdAt: Date.now(),
      lastLogin: Date.now(),
    });

    return { success: true, user: { name: finalName, mobile: cleanMobile } };
  },
});

export const loginUser = mutation({
  handler: async (ctx, args) => {
    const cleanMobile = String(args.mobile || "").replace(/\D/g, "");
    const cleanPin = String(args.pin || "").trim();

    const user = await ctx.db.query("users")
      .filter((q) => q.eq(q.field("mobile"), cleanMobile))
      .first();

    if (!user) {
      return { success: false, error: "Account not found. Please create an account first." };
    }
    if (user.pin !== cleanPin) {
      return { success: false, error: "Incorrect PIN. Please try again." };
    }

    await ctx.db.patch(user._id, { lastLogin: Date.now() });
    return { success: true, user: { name: user.name, mobile: user.mobile } };
  },
});

export const getAllUsers = query({
  handler: async (ctx) => {
    return await ctx.db.query("users").order("desc").collect();
  },
});

export const deleteUser = mutation({
  handler: async (ctx, args) => {
    await ctx.db.delete(args.userId);
  },
});

export const startDirectChat = mutation({
  handler: async (ctx, args) => {
    const myMob = String(args.myMobile || "").replace(/\D/g, "");
    let roomId = "";
    let chatTitle = "";

    if (args.targetMobile === "ADMIN") {
      roomId = `admin_${myMob}`;
      chatTitle = "Admin Support";
    } else {
      const targetMob = String(args.targetMobile || "").replace(/\D/g, "");
      if (targetMob === myMob) {
        return { success: false, error: "You cannot start a chat with your own number." };
      }
      const targetUser = await ctx.db.query("users")
        .filter((q) => q.eq(q.field("mobile"), targetMob))
        .first();

      if (!targetUser) {
        return { success: false, error: "No account found with this mobile number." };
      }

      const pair = [myMob, targetMob].sort();
      roomId = `dm_${pair[0]}_${pair[1]}`;
      chatTitle = targetUser.name;
    }

    const existingMsg = await ctx.db.query("messages")
      .filter((q) => q.eq(q.field("roomId"), roomId))
      .first();

    if (!existingMsg) {
      await ctx.db.insert("messages", {
        roomId: roomId,
        text: "Chat started.",
        sender: "System",
        timestamp: Date.now(),
        isRead: true,
      });
    }

    return { success: true, roomId, chatTitle };
  },
});

export const getUserChats = query({
  handler: async (ctx, args) => {
    const myMob = String(args.mobile || "").replace(/\D/g, "");
    const myName = args.name || "";
    if (!myMob) return [];

    const messages = await ctx.db.query("messages").order("desc").collect();
    const users = await ctx.db.query("users").collect();
    const userMap = {};
    for (const u of users) {
      userMap[u.mobile] = u.name;
    }

    const chats = {};

    for (const msg of messages) {
      let isMine = false;
      let otherMobile = "";
      let displayName = "";

      if (msg.roomId === `admin_${myMob}`) {
        isMine = true;
        otherMobile = "ADMIN";
        displayName = "Admin Support";
      } else if (msg.roomId.startsWith("dm_")) {
        const parts = msg.roomId.split("_");
        if (parts[1] === myMob || parts[2] === myMob) {
          isMine = true;
          otherMobile = parts[1] === myMob ? parts[2] : parts[1];
          displayName = userMap[otherMobile] || otherMobile;
        }
      }

      if (!isMine) continue;

      if (!chats[msg.roomId]) {
        chats[msg.roomId] = {
          roomId: msg.roomId,
          otherMobile,
          displayName,
          lastMessage: msg.text || (msg.fileType ? "📷 Media File" : "New message"),
          timestamp: msg.timestamp,
          unreadCount: 0,
        };
      }

      if (msg.sender !== "System" && msg.sender !== myName && !msg.isRead) {
        chats[msg.roomId].unreadCount += 1;
      }
    }

    return Object.values(chats).sort((a, b) => b.timestamp - a.timestamp);
  },
});
