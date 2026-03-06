const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const axios = require('axios');
const express = require('express');
const app = express();

const DJANGO_URL = 'http://127.0.0.1:8000/api/agents';

const WELCOME_INTRO = `Welcome to Dosta. I am the digital assistant to Ammar Alekili, our Director of Culinary & Operation. 

Recognized as an award-winning chef across the Middle East and Africa, Chef Ammar brings over 25 years of luxury dining expertise—as seen on Dubai TV, MBC, and Sky News Arabia—directly to your event.

How can I help you craft an exceptional culinary experience today?`;

const LANG_SELECTION_PROMPT = `Please select your preferred language by typing the number:
1. English
2. Arabic`;

const SERVICE_MENU = {
    'en': `How can we assist you today?
1. Dosta Offers (Sales & Catering)
2. Complaints or Suggestions`,
    'ar': `كيف يمكننا مساعدتنا اليوم؟
1. عروض دوستا (المبيعات والتموين)
2. الشكاوى أو الاقتراحات`
};

const SALES_INTRO = {
    'en': `To help me plan your perfect event, could you please tell me your name?

What type of event are you planning? Please reply with a number:
1. Iftar
2. Sohour
3. Iftar Box
4. Catering & Event`,
    'ar': `لمساعدتي في التخطيط لحدثك المثالي، هل يمكنك إخباري باسمك؟

ما هو نوع الحدث الذي تخطط له؟ يرجى الرد برقم:
1. إفطار
2. سحور
3. صندوق إفطار
4. تموين وفعاليات`
};

const CS_INTRO = {
    'en': `Please describe the details of your complaint or suggestion here and I will make sure it reaches our management team immediately.`,
    'ar': `يرجى وصف تفاصيل شكواك أو اقتراحك هنا وسأحرص على وصولها إلى فريق الإدارة لدينا على الفور.`
};

let client;
let outreachTimeout;

// Helper to update gateway status in Django
async function updateGatewayStatus(data) {
    console.log(`[*] Reporting status to Django: ${data.status} ${data.phone_number || ''}`);
    try {
        const res = await axios.post(`${DJANGO_URL}/whatsapp/status/`, data);
        console.log(`[+] Django response: ${res.data.message}`);
    } catch (err) {
        console.error('[!] Error reporting status to Django:', err.response?.data || err.message);
    }
}

function initClient() {
    console.log('[*] Initializing WhatsApp Client...');

    client = new Client({
        authStrategy: new LocalAuth(),
        puppeteer: {
            args: ['--no-sandbox', '--disable-setuid-sandbox'],
        }
    });

    // Generate and output QR Code for WhatsApp Web login
    client.on('qr', async (qr) => {
        console.log('\n=============================================');
        console.log('SCAN THIS QR CODE WITH YOUR WHATSAPP APP');
        console.log('=============================================\n');
        qrcode.generate(qr, { small: true });

        // Generate Base64 QR for Dashboard
        try {
            const qrImage = await QRCode.toDataURL(qr);
            updateGatewayStatus({
                status: 'QR_READY',
                qr_code: qrImage
            });
        } catch (err) {
            console.error('[!] QR conversion error:', err);
        }
    });

    // When client is successfully authenticated
    client.on('ready', () => {
        console.log('\n[SUCCESS] Dosta WhatsApp Bot is completely connected and ready!');
        console.log('[*] Starting automated Lead Generation Outreach engine...\n');

        // Report success to dashboard
        updateGatewayStatus({
            status: 'CONNECTED',
            phone_number: client.info.wid.user,
            qr_code: null
        });

        // Start outreach cycle
        runOutreachCycle();
    });

    client.on('disconnected', (reason) => {
        console.log('[!] WhatsApp was logged out:', reason);
        updateGatewayStatus({
            status: 'DISCONNECTED',
            phone_number: null,
            qr_code: null
        });

        // AUTO RE-INIT: Wait 5 seconds and try to get a new QR code automatically
        console.log('[*] Session lost. Re-initializing in 5s...');
        setTimeout(() => {
            initClient();
        }, 5000);
    });

    // Inbound Message Handler
    client.on('message', async msg => {
        // 0. Ignore status updates and broadcasts to prevent "My Status" spam
        if (msg.from === 'status@broadcast' || msg.from.includes('@broadcast')) {
            return;
        }

        const rawPhone = msg.from;
        const phone = rawPhone.replace(/@c\.us|@s\.whatsapp\.net|@lid/g, '');
        try {
            // 1. Get/Create State from Django
            const stateRes = await axios.get(`${DJANGO_URL}/state/${phone}/`);
            const session = stateRes.data;

            let replyText = "";
            let nextState = session.state;
            let nextLang = session.language;
            let nextAgent = session.agent_type;
            let nextLoopCounter = session.loop_counter || 0;
            let nextIsBot = session.is_bot || false;

            const body = msg.body.trim();

            // 0. Manual reset before ANY bot detection
            if (body.toLowerCase() === 'reset' || body.toLowerCase() === 'restart' || body.toLowerCase() === '/start') {
                console.log(`[*] Manual reset triggered for ${phone}`);
                nextState = 'LANG_SELECT';
                nextLang = null;
                nextAgent = null;
                nextLoopCounter = 0;
                nextIsBot = false;

                if (global.messageCache && global.messageCache[phone]) {
                    global.messageCache[phone] = { text: '', count: 0 };
                }

                replyText = WELCOME_INTRO + "\n\n" + LANG_SELECTION_PROMPT;
                // We let it fall through to the send and state sync sections at the bottom
                isStartMsgOverride = true;
            }

            if (!(typeof isStartMsgOverride !== 'undefined' && isStartMsgOverride)) {
                // 1a. Bot Detection: Check if msg looks like an auto-reply

                const botSignatures = [
                    /thank you for contacting/i,
                    /auto-reply/i,
                    /unified number/i,
                    /avail our services/i,
                    /our services have moved/i,
                    /please do not reply/i,
                    /hi! there! thanks for contacting/i,
                    /this is an automated/i
                ];
                const isBotMatch = botSignatures.some(sig => sig.test(body));

                // 1b. Duplicate Message Detection (Tight Loop Breaker)
                if (!global.messageCache) global.messageCache = {};
                const cache = global.messageCache[phone] || { text: '', count: 0 };

                if (cache.text === body && body.length > 0) {
                    cache.count++;
                } else {
                    cache.text = body;
                    cache.count = 1;
                }
                global.messageCache[phone] = cache;

                if (cache.count >= 3 || isBotMatch || session.is_bot) {
                    console.log(`[!] Bot detected or threshold reached for ${phone}. Skipping reply.`);
                    if ((isBotMatch || cache.count >= 3) && !session.is_bot) {
                        nextIsBot = true;
                        await axios.post(`${DJANGO_URL}/state/${phone}/`, { is_bot: true });
                    }
                    return;
                }

                // 1c. Loop Prevention: Stop if we've sent too many unrecognised replies
                if (session.loop_counter >= 3) {
                    console.log(`[!] Loop threshold reached for ${phone}. Silence mode active.`);
                    return;
                }

            } // End of isStartMsgOverride check bypass

            const isStartMsg = body.toLowerCase() === 'hi' || body.toLowerCase() === 'hello';

            if (isStartMsg && !(typeof isStartMsgOverride !== 'undefined' && isStartMsgOverride)) {
                if (session.state === 'START' || session.state === 'WAITING_FOR_LEAD_REPLY' || body.toLowerCase() === '/start') {
                    replyText = WELCOME_INTRO + "\n\n" + LANG_SELECTION_PROMPT;
                    nextState = 'LANG_SELECT';
                    nextLoopCounter = 0;
                } else {
                    // If they say "Hi" while already in a flow, treat it as an invalid input for that flow
                    // This prevents bots from resetting the loop counter by just saying "Hi"
                    nextLoopCounter = (session.loop_counter || 0) + 1;
                    if (session.state === 'LANG_SELECT') {
                        replyText = "Please reply with 1 for English or 2 for Arabic.";
                    } else if (session.state === 'SERVICE_SELECT') {
                        const lang = session.language || 'en';
                        replyText = lang === 'ar' ? "يرجى اختيار 1 أو 2." : "Please choose 1 or 2.";
                    }
                }
            }
            else if (session.state === 'WAITING_FOR_LEAD_REPLY') {
                // If they reply to our outreach, we force them to pick a language first
                replyText = LANG_SELECTION_PROMPT;
                nextState = 'LANG_SELECT';
                nextLoopCounter = 0;
            }
            else if (session.state === 'LANG_SELECT') {
                if (body === '1' || body.toLowerCase() === 'english') {
                    nextLang = 'en';
                    replyText = SERVICE_MENU['en'];
                    nextState = 'SERVICE_SELECT';
                    nextLoopCounter = 0;
                } else if (body === '2' || body.toLowerCase() === 'arabic') {
                    nextLang = 'ar';
                    replyText = SERVICE_MENU['ar'];
                    nextState = 'SERVICE_SELECT';
                    nextLoopCounter = 0;
                } else {
                    replyText = "Please reply with 1 for English or 2 for Arabic.";
                    nextLoopCounter = (session.loop_counter || 0) + 1;
                }
            }
            else if (session.state === 'SERVICE_SELECT') {
                const lang = session.language || 'en';
                if (body === '1') {
                    nextAgent = 'sales';
                    replyText = SALES_INTRO[lang];
                    nextState = 'AI_CHAT';
                    nextLoopCounter = 0;
                } else if (body === '2') {
                    nextAgent = 'customer_service';
                    replyText = CS_INTRO[lang];
                    nextState = 'AI_CHAT';
                    nextLoopCounter = 0;
                } else {
                    replyText = lang === 'ar' ? "يرجى اختيار 1 أو 2." : "Please choose 1 or 2.";
                    nextLoopCounter = (session.loop_counter || 0) + 1;
                }
            }
            else if (session.state === 'AI_CHAT') {
                // Forward to AI Agent
                console.log(`[*] Routing inbound from ${phone} to ${session.agent_type} agent...`);
                console.log(`[*] Message body: "${body}"`);
                try {
                    const aiRes = await axios.post(`${DJANGO_URL}/chat/`, {
                        agent_type: session.agent_type,
                        message: body,
                        phone: phone // Pass phone for context if needed
                    });
                    replyText = aiRes.data.reply;
                    nextLoopCounter = 0;
                } catch (err) {
                    console.error('[!] AI Chat Error:', err.response?.data || err.message);
                    replyText = "Sorry, I encountered an error. Please try again later.";
                }
            }

            // 3. Send Reply
            if (replyText) {
                await client.sendMessage(msg.from, replyText, { linkPreview: false });
            }

            // 4. Update State in Django
            await axios.post(`${DJANGO_URL}/state/${phone}/`, {
                state: nextState,
                language: nextLang,
                agent_type: nextAgent,
                loop_counter: nextLoopCounter,
                is_bot: nextIsBot
            });

        } catch (err) {
            console.error('[!] Inbound handle error:', err.message);
        }
    });

    client.on('auth_failure', msg => {
        console.error('[ERROR] Authentication failed:', msg);
    });

    client.initialize();
}

async function runOutreachCycle() {
    try {
        await processLeads();
    } catch (err) {
        console.error('[!] Outreach cycle error:', err.message);
    }

    // Wait 10 minutes AFTER finishing the current batch before checking for more
    console.log('[*] Cycle complete. Waiting 10m before next check...');
    if (outreachTimeout) clearTimeout(outreachTimeout);
    outreachTimeout = setTimeout(runOutreachCycle, 600000);
}

// Main function to check for leads and send messages
async function processLeads() {
    try {
        // 0. Check if lead generation is paused
        const statusRes = await axios.get(`${DJANGO_URL}/status/lead_gen/`);
        if (statusRes.data.is_paused) {
            console.log('[*] Lead generation is PAUSED. Skipping outreach cycle.');
            return;
        }

        // 1. Fetch new leads from Django backend
        const leadResponse = await axios.get(`${DJANGO_URL}/leads/`);
        const leads = leadResponse.data.leads;

        if (!leads || leads.length === 0) {
            console.log('[-] No new leads found.');
            return;
        }

        console.log(`[+] Found ${leads.length} new leads. Starting outreach!`);

        for (const lead of leads) {
            // Re-check pause status inside the loop to allow immediate stop
            const recheckStatus = await axios.get(`${DJANGO_URL}/status/lead_gen/`);
            if (recheckStatus.data.is_paused) {
                console.log('[*] Lead generation was PAUSED mid-batch. Stopping current batch.');
                return;
            }

            console.log(`\n[-] Processing outreach for: ${lead.company_name} (${lead.phone_number})`);

            try {
                // IMMEDIATE UPDATE: Mark as contacted first to prevent other potential bot instances from picking it up
                // and to reflect "Working" status on the dashboard
                await axios.post(`${DJANGO_URL}/leads/`, {
                    id: lead.id,
                    status: 'Contacted'
                });

                // 2. Ask the Dosta AI Agent to draft a custom message
                const prompt = `Write a very short, friendly, 2-sentence WhatsApp outreach message introducing Dosta's corporate catering and smart vending machines to the company "${lead.company_name}". Do not include generic subject lines or placeholder brackets, just the raw message.`;

                const aiResponse = await axios.post(`${DJANGO_URL}/chat/`, {
                    agent_type: 'lead_gen',
                    message: prompt
                });

                const messageToSend = aiResponse.data.reply;
                console.log(`[AI Drafted Message]:\n${messageToSend}`);

                // 3. Send message via WhatsApp
                const formattedNumber = lead.phone_number.replace('+', '') + '@c.us';

                const isRegistered = await client.isRegisteredUser(formattedNumber);
                if (!isRegistered) {
                    console.log(`[!] Number ${lead.phone_number} is NOT registered on WhatsApp. Marking as failed.`);
                    await axios.post(`${DJANGO_URL}/leads/`, {
                        id: lead.id,
                        status: 'Failed'
                    });
                    continue;
                }

                const combinedMsg = `${messageToSend}\n\n${WELCOME_INTRO}`;

                // --- MEDIA SUPPORT ---
                const assetsDir = path.join(__dirname, 'outreach_assets');
                let mediaFiles = [];
                try {
                    mediaFiles = fs.readdirSync(assetsDir).filter(f => /\.(jpg|jpeg|png|mp4|webp)$/i.test(f));
                } catch (e) { console.error("Error reading assets dir:", e); }

                if (mediaFiles.length > 0) {
                    console.log(`[*] Sending ${mediaFiles.length} media files to ${lead.phone_number}...`);
                    for (let i = 0; i < mediaFiles.length; i++) {
                        const file = mediaFiles[i];
                        try {
                            const media = MessageMedia.fromFilePath(path.join(assetsDir, file));
                            if (i === 0) {
                                // First media gets the full text as caption
                                await client.sendMessage(formattedNumber, media, { caption: combinedMsg });
                            } else {
                                // Sequential media files sent alone
                                await client.sendMessage(formattedNumber, media);
                            }
                        } catch (mediaErr) {
                            console.error(`[!] Failed to send media ${file}:`, mediaErr.message);
                        }
                    }
                } else {
                    // Fallback to text-only if no media found
                    await client.sendMessage(formattedNumber, combinedMsg, { linkPreview: false });
                }

                console.log(`[+] Outreach successfully sent to ${lead.phone_number}!`);

                const userPhone = formattedNumber.replace('@c.us', '');
                await axios.post(`${DJANGO_URL}/state/${userPhone}/`, {
                    state: 'WAITING_FOR_LEAD_REPLY',
                    agent_type: 'sales'
                });

            } catch (err) {
                console.error(`[!] Failed to process lead ${lead.company_name}:`, err.message);
                await axios.post(`${DJANGO_URL}/leads/`, {
                    id: lead.id,
                    status: 'Failed'
                }).catch(e => console.error(e));
            }

            // Wait between messages: 2 to 3 minutes (120000 to 180000 ms)
            const delay = Math.floor(Math.random() * (180000 - 120000 + 1)) + 120000;
            console.log(`[*] Waiting ${delay / 1000} seconds before messaging the next lead...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }

    } catch (error) {
        console.error('[!] Error connecting to Django API:', error.message);
    }
}

// --- RESET SERVER ---
// Simple Express server to listen for reset commands from Django
app.post('/reset', (req, res) => {
    console.log('[*] Reset command received from Dashboard. Clearing session...');

    // Stop outreach
    if (outreachTimeout) clearTimeout(outreachTimeout);

    const cleanup = async () => {
        try {
            if (client) {
                console.log('[*] Logging out and destroying old client...');
                await client.logout().catch(() => { }); // Catch logout errors if not logged in
                await client.destroy().catch(() => { }); // Catch destroy errors
            }
        } catch (e) {
            console.error('[!] Cleanup error:', e);
        }
        console.log('[*] Restarting WhatsApp session for new login...');
        initClient();
    };

    cleanup();
    res.json({ success: true, message: "Bot internal reset initiated" });
});

app.listen(3001, () => {
    console.log('[*] Reset Listener listening on port 3001');

    // Immediate status report on boot
    updateGatewayStatus({
        status: 'DISCONNECTED',
        qr_code: null
    });
    initClient();
});
