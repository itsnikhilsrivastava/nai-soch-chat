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
    const groups = await ctx.db.query("groups").collect();

    const userMap = {};
    for (const u of users) userMap[u.mobile] = u.name;

    const groupMap = {};
    for (const g of groups) groupMap[g.roomId] = g.name;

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
        } else if (msg.roomId.startsWith("grp_")) {
          label = `👥 ${groupMap[msg.roomId] || msg.roomId}`;
        }

        let preview = msg.text;
        if (!preview) {
          if (msg.fileType === "audio") preview = "🎤 Voice Message";
          else if (msg.fileType === "video") preview = "🎥 Video";
          else if (msg.fileType === "image") preview = "📷 Photo";
          else preview = "New message";
        }

        rooms[msg.roomId] = {
          roomId: msg.roomId,
          displayLabel: label,
          lastMessage: preview,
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
    for (const msg of messages) await ctx.db.delete(msg._id);

    const presences = await ctx.db.query("presence")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .collect();
    for (const p of presences) await ctx.db.delete(p._id);

    if (args.roomId.startsWith("grp_")) {
      const grp = await ctx.db.query("groups")
        .filter((q) => q.eq(q.field("roomId"), args.roomId))
        .first();
      if (grp) await ctx.db.delete(grp._id);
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

// --- USER ACCOUNTS (MOBILE + PIN + PROFILE PHOTO) ---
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
      avatarStorageId: null,
      createdAt: Date.now(),
      lastLogin: Date.now(),
    });

    return { success: true, user: { name: finalName, mobile: cleanMobile, avatarUrl: null } };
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
    let avatarUrl = null;
    if (user.avatarStorageId) {
      avatarUrl = await ctx.storage.getUrl(user.avatarStorageId);
    }

    return { success: true, user: { name: user.name, mobile: user.mobile, avatarUrl } };
  },
});

export const updateUserAvatar = mutation({
  handler: async (ctx, args) => {
    const cleanMobile = String(args.mobile || "").replace(/\D/g, "");
    const user = await ctx.db.query("users")
      .filter((q) => q.eq(q.field("mobile"), cleanMobile))
      .first();

    if (!user) return { success: false, error: "User not found." };

    await ctx.db.patch(user._id, { avatarStorageId: args.storageId });
    const avatarUrl = await ctx.storage.getUrl(args.storageId);
    return { success: true, avatarUrl };
  },
});

export const getAllUsers = query({
  handler: async (ctx) => {
    const users = await ctx.db.query("users").order("desc").collect();
    return Promise.all(
      users.map(async (u) => {
        let avatarUrl = null;
        if (u.avatarStorageId) {
          avatarUrl = await ctx.storage.getUrl(u.avatarStorageId);
        }
        return { ...u, avatarUrl };
      })
    );
  },
});

export const deleteUser = mutation({
  handler: async (ctx, args) => {
    await ctx.db.delete(args.userId);
  },
});

// --- DIRECT CHAT & GROUPS ---
export const startDirectChat = mutation({
  handler: async (ctx, args) => {
    const myMob = String(args.myMobile || "").replace(/\D/g, "");
    let roomId = "";
    let chatTitle = "";
    let avatarUrl = null;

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
      if (targetUser.avatarStorageId) {
        avatarUrl = await ctx.storage.getUrl(targetUser.avatarStorageId);
      }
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

    return { success: true, roomId, chatTitle, avatarUrl };
  },
});

export const createGroup = mutation({
  handler: async (ctx, args) => {
    const groupName = String(args.name || "").trim();
    const creatorMob = String(args.creatorMobile || "").replace(/\D/g, "");
    const creatorName = String(args.creatorName || creatorMob).trim();

    if (!groupName) {
      return { success: false, error: "Please enter a group name." };
    }

    const rawList = Array.isArray(args.memberMobiles) ? args.memberMobiles : [];
    const memberSet = new Set([creatorMob]);

    for (const raw of rawList) {
      const clean = String(raw || "").replace(/\D/g, "");
      if (clean.length >= 10 && clean !== creatorMob) {
        const exists = await ctx.db.query("users")
          .filter((q) => q.eq(q.field("mobile"), clean))
          .first();
        if (exists) {
          memberSet.add(clean);
        }
      }
    }

    const members = Array.from(memberSet);
    const roomId = "grp_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1000);

    await ctx.db.insert("groups", {
      roomId,
      name: groupName,
      createdBy: creatorMob,
      members,
      avatarStorageId: args.avatarStorageId || null,
      createdAt: Date.now(),
    });

    await ctx.db.insert("messages", {
      roomId,
      text: `👥 Group "${groupName}" created by ${creatorName} (${members.length} members).`,
      sender: "System",
      timestamp: Date.now(),
      isRead: true,
    });

    let avatarUrl = null;
    if (args.avatarStorageId) {
      avatarUrl = await ctx.storage.getUrl(args.avatarStorageId);
    }

    return { success: true, roomId, groupName, members, avatarUrl };
  },
});

export const addGroupMember = mutation({
  handler: async (ctx, args) => {
    const cleanMob = String(args.mobile || "").replace(/\D/g, "");
    const user = await ctx.db.query("users")
      .filter((q) => q.eq(q.field("mobile"), cleanMob))
      .first();

    if (!user) {
      return { success: false, error: "No registered account found with this mobile number." };
    }

    const grp = await ctx.db.query("groups")
      .filter((q) => q.eq(q.field("roomId"), args.roomId))
      .first();

    if (!grp) return { success: false, error: "Group not found." };

    const members = grp.members || [];
    if (members.includes(cleanMob)) {
      return { success: false, error: `${user.name} is already in this group.` };
    }

    const updated = [...members, cleanMob];
    await ctx.db.patch(grp._id, { members: updated });

    await ctx.db.insert("messages", {
      roomId: args.roomId,
      text: `➕ ${user.name} was added by ${args.addedBy || "a member"}.`,
      sender: "System",
      timestamp: Date.now(),
      isRead: true,
    });

    return { success: true, memberName: user.name, members: updated };
  },
});

export const getUserChats = query({
  handler: async (ctx, args) => {
    const myMob = String(args.mobile || "").replace(/\D/g, "");
    const myName = args.name || "";
    if (!myMob) return [];

    const messages = await ctx.db.query("messages").order("desc").collect();
    const users = await ctx.db.query("users").collect();
    const groups = await ctx.db.query("groups").collect();

    const userMap = {};
    for (const u of users) {
      let avatarUrl = null;
      if (u.avatarStorageId) avatarUrl = await ctx.storage.getUrl(u.avatarStorageId);
      userMap[u.mobile] = { name: u.name, avatarUrl };
    }

    const groupMap = {};
    for (const g of groups) {
      if ((g.members || []).includes(myMob)) {
        let avatarUrl = null;
        if (g.avatarStorageId) avatarUrl = await ctx.storage.getUrl(g.avatarStorageId);
        groupMap[g.roomId] = {
          name: g.name,
          members: g.members || [],
          avatarUrl,
          createdAt: g.createdAt,
        };
      }
    }

    const chats = {};

    for (const msg of messages) {
      let isMine = false;
      let isGroup = false;
      let otherMobile = "";
      let displayName = "";
      let avatarUrl = null;
      let members = [];

      if (msg.roomId === `admin_${myMob}`) {
        isMine = true;
        otherMobile = "ADMIN";
        displayName = "Admin Support";
      } else if (msg.roomId.startsWith("dm_")) {
        const parts = msg.roomId.split("_");
        if (parts[1] === myMob || parts[2] === myMob) {
          isMine = true;
          otherMobile = parts[1] === myMob ? parts[2] : parts[1];
          displayName = userMap[otherMobile]?.name || otherMobile;
          avatarUrl = userMap[otherMobile]?.avatarUrl || null;
        }
      } else if (msg.roomId.startsWith("grp_") && groupMap[msg.roomId]) {
        isMine = true;
        isGroup = true;
        const g = groupMap[msg.roomId];
        displayName = g.name;
        avatarUrl = g.avatarUrl;
        members = g.members;
      }

      if (!isMine) continue;

      if (!chats[msg.roomId]) {
        let preview = msg.text;
        if (!preview) {
          if (msg.fileType === "audio") preview = "🎤 Voice Message";
          else if (msg.fileType === "video") preview = "🎥 Video";
          else if (msg.fileType === "image") preview = "📷 Photo";
          else preview = "New message";
        }
        chats[msg.roomId] = {
          roomId: msg.roomId,
          isGroup,
          otherMobile,
          members,
          displayName,
          avatarUrl,
          lastMessage: preview,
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
