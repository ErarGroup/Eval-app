import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
import { PrismaClient } from '@prisma/client';
import xlsx from 'xlsx';
import nodemailer from 'nodemailer';
import PDFDocument from 'pdfkit';
import * as archiverModule from 'archiver';
const { ZipArchive } = archiverModule as any;

const app = express();
const prisma = new PrismaClient();

app.use(cors());
app.use(express.json());

// Set up Nodemailer Ethereal testing service
let transporter: any;
nodemailer.createTestAccount((err, account) => {
    if (err) {
        console.error('Failed to create a testing email account. ' + err.message);
    } else {
        console.log('Ethereal Credentials obtained for emailing.');
        transporter = nodemailer.createTransport({
            host: account.smtp.host,
            port: account.smtp.port,
            secure: account.smtp.secure,
            auth: {
                user: account.user,
                pass: account.pass
            }
        });
    }
});

// Global Roster Cache mapped once at backend spinup
let cache: any[] = [];

const GOOGLE_SHEET_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQBxzPsCsNC5NMWFTfPOc5MXAsoXH1EjeC8nrE9uYdA8MOJLq7z8ttaOUo-O32EHg/pub?output=csv';

async function syncRoster() {
  try {
    const response = await fetch(`${GOOGLE_SHEET_CSV_URL}&_t=${Date.now()}`, { cache: 'no-store' });
    const arrayBuffer = await response.arrayBuffer();
    const workbook = xlsx.read(arrayBuffer, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rawData: any[] = xlsx.utils.sheet_to_json(sheet);
    
    const parsedRoster = rawData.map(d => {
      // New sheet format: Program, Division, Team, Head Coach, Player ID, Player Name, Parent Email
      const full = String(d['Player Name'] || '').trim();

      // Parent Email may contain multiple semicolon-separated addresses
      const rawEmails = String(d['Parent Email'] || '');
      const validEmails = [...new Set(
        rawEmails
          .split(';')
          .map((e: string) => e.trim().toLowerCase())
          .filter((e: string) => e.includes('@'))
      )];

      return {
        program: String(d['Program'] || '').trim(),
        team: String(d['Team'] || '').trim(),
        age: String(d['Division'] || '').trim(),
        name: full,
        emails: validEmails
      };
    }).filter(d => d.name !== '' || d.team !== '');
    
    // Deduplicate
    cache = parsedRoster.filter((value, index, self) => 
      index === self.findIndex((t) => (
        t.name === value.name && t.team === value.team && t.program === value.program && t.age === value.age
      ))
    );

    console.log(`Roster synced securely from Google Sheets! ${cache.length} active players loaded.`);
  } catch (e) {
    console.error('CRITICAL: Failed to sync Google Sheets Roster.', e);
  }
}

// Initial Sync & Auto-Refresh Setup
syncRoster();
setInterval(syncRoster, 1000 * 60 * 60); // Auto-refreshes roster every hour behind the scenes

app.get('/api/roster', (req, res) => {
  res.json(cache);
});

app.post('/api/roster/refresh', async (req, res) => {
  try {
    await syncRoster();
    res.json({ success: true, count: cache.length, roster: cache });
  } catch (error) {
    console.error('Manual Roster Refresh Error:', error);
    res.status(500).json({ error: 'Failed to refresh roster.' });
  }
});

app.post('/api/evaluations', async (req, res) => {
  try {
    const { playerName, age, team, date, coach, mindsetAvg, physicalAvg, technicalAvg, tacticalAvg, detailedScores, comments } = req.body;
    const evaluation = await prisma.evaluation.create({
      data: { playerName, age, team, date, coach, mindsetAvg, physicalAvg, technicalAvg, tacticalAvg, detailedScores, comments }
    });
    
    // Shoot off ethereal email!
    if(transporter) {
       const targetParentEmails = req.body.parentEmails && req.body.parentEmails.length > 0 
           ? req.body.parentEmails.join(', ')
           : 'dos@deltonasoccer.com'; // Failure fallback

       let message = {
          from: 'Coach Eval System <coach@deltonasoccer.com>',
          to: targetParentEmails,
          cc: 'dos@deltonasoccer.com',
          subject: `DYSC Player Evaluation: ${req.body.playerName}`,
          text: `A new evaluation was just completed by the Coach for ${req.body.playerName} [${req.body.team}].\n\nMindset: ${req.body.mindsetAvg}\nPhysical: ${req.body.physicalAvg}\nTech: ${req.body.technicalAvg}\nTactical: ${req.body.tacticalAvg}\n\nA final PDF generation was printed successfully.`,
       };
       transporter.sendMail(message, (err: any, info: any) => {
          if (err) console.log('Email Error occurred. ' + err.message);
          else {
              console.log('Final Email Message Successfully Sent: %s', info.messageId);
              console.log('Preview Final Dispatch Payload here: %s', nodemailer.getTestMessageUrl(info));
          }
       });
    }

    res.json(evaluation);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to create evaluation' });
  }
});

app.get('/api/evaluations', async (req, res) => {
  try {
    const evaluations = await prisma.evaluation.findMany({ orderBy: { createdAt: 'desc' } });
    res.json(evaluations);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch evaluations' });
  }
});

app.get('/api/evaluations/:id', async (req, res) => {
  try {
    const evaluation = await prisma.evaluation.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!evaluation) return res.status(404).json({ error: 'Not found' });
    res.json(evaluation);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch evaluation' });
  }
});

app.delete('/api/evaluations/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid evaluation ID.' });
    await prisma.evaluation.delete({ where: { id } });
    res.json({ success: true, deletedId: id });
  } catch (error: any) {
    if (error?.code === 'P2025') return res.status(404).json({ error: 'Evaluation not found.' });
    console.error('Delete Evaluation Error:', error);
    res.status(500).json({ error: 'Failed to delete evaluation.' });
  }
});

app.post('/api/evaluations/delete', async (req, res) => {
  try {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Please select at least one evaluation to delete.' });
    }
    const numericIds = ids.map((n: any) => parseInt(String(n), 10)).filter((n: number) => !isNaN(n));
    if (numericIds.length === 0) {
      return res.status(400).json({ error: 'No valid evaluation IDs provided.' });
    }
    const result = await prisma.evaluation.deleteMany({ where: { id: { in: numericIds } } });
    res.json({ success: true, deletedCount: result.count });
  } catch (error) {
    console.error('Bulk Delete Evaluations Error:', error);
    res.status(500).json({ error: 'Failed to delete selected evaluations.' });
  }
});

app.get('/api/targets', async (req, res) => {
  try {
    let target = await prisma.clubTarget.findUnique({ where: { id: 1 } });
    if (!target) {
      target = await prisma.clubTarget.create({
        data: { id: 1, mindsetAvg: 3.0, physicalAvg: 3.0, technicalAvg: 3.0, tacticalAvg: 3.0 }
      });
    }
    res.json(target);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch targets' });
  }
});

app.post('/api/targets', async (req, res) => {
  try {
    const { mindsetAvg, physicalAvg, technicalAvg, tacticalAvg } = req.body;
    const target = await prisma.clubTarget.upsert({
      where: { id: 1 },
      update: { mindsetAvg, physicalAvg, technicalAvg, tacticalAvg },
      create: { id: 1, mindsetAvg, physicalAvg, technicalAvg, tacticalAvg }
    });
    res.json(target);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update targets' });
  }
});

app.get('/api/team-targets', async (req, res) => {
  try {
    const targets = await prisma.teamTarget.findMany();
    res.json(targets);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch team targets' });
  }
});

app.post('/api/team-targets', async (req, res) => {
  try {
    const { teamName, mindsetAvg, physicalAvg, technicalAvg, tacticalAvg } = req.body;
    const target = await prisma.teamTarget.upsert({
      where: { teamName: teamName.toLowerCase() },
      update: { mindsetAvg, physicalAvg, technicalAvg, tacticalAvg },
      create: { teamName: teamName.toLowerCase(), mindsetAvg, physicalAvg, technicalAvg, tacticalAvg }
    });
    res.json(target);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update team targets' });
  }
});

app.get('/api/presets', async (req, res) => {
  try {
    const config = await prisma.presetConfig.findUnique({ where: { id: 1 } });
    res.json(config ? JSON.parse(config.data) : null);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch presets' });
  }
});

app.post('/api/presets', async (req, res) => {
  try {
    const data = JSON.stringify(req.body);
    await prisma.presetConfig.upsert({
      where: { id: 1 },
      update: { data },
      create: { id: 1, data }
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save presets' });
  }
});

const PDF_PILLARS: Record<string, { title: string; items: string[] }> = {
  mindset: {
    title: '1. Mindset & Behavior',
    items: ['Punctual', 'Correct Uniform', 'Coachable', 'Positive', 'Decision w/ Ball', 'Creative w/ Ball', 'Confidence w/ Ball', 'Determination w/ Ball', 'Verbal comms', 'Body language', 'Supports a play', 'Performance consistency']
  },
  physical: {
    title: '2. Physical Conditioning',
    items: ['Agility & coordination', 'Foot Work', 'Endurance', 'Reaction & Awareness', 'Speed & explosion']
  },
  technical: {
    title: '3. Technical Skills',
    items: ['Ball control (receiving)', 'Dribbling w/ ball', 'Passing Ball', 'Shooting Ball', 'Trapping Ball', 'Shielding the ball']
  },
  tactical: {
    title: '4. Tactical Awareness',
    items: ['Positioning w/ ball', 'Positioning NO ball', 'Defensive movement', 'Offensive movement', 'Defensive Counter', 'Offensive Counter']
  }
};

const PDF_GLOSSARY: Array<[string, string]> = [
  ['Punctual', 'Arrives on time and is fully ready (gear, mindset) for all practice and game activities.'],
  ['Correct Uniform', 'Wears all required and appropriate team gear as instructed for both practice and games.'],
  ['Coachable', 'Actively listens to coaches, positively accepts feedback, and attempts to apply instructions immediately.'],
  ['Positive', 'Maintains a positive attitude, encourages teammates, and recovers quickly from personal and team mistakes.'],
  ['Decision w/ Ball', 'Chooses the correct action (pass, dribble, or shoot) quickly and effectively based on the immediate situation on the field.'],
  ['Creative w/ Ball', 'Looks up to observe the field, recognizes open space or teammates, and attempts innovative solutions when pressured.'],
  ['Confidence w/ Ball', 'Plays without fear of making mistakes, demands the ball from teammates, and remains calm under defensive pressure.'],
  ['Determination w/ Ball', 'Exhibits a strong will to fight for possession, win 50/50 balls, and commit fully to defensive and offensive efforts.'],
  ['Verbal comms', "Clearly and effectively speaks to teammates (e.g., calling for the ball, providing warnings like 'Man On,' or giving tactical instructions)."],
  ['Body language', 'Displays focused, motivated, and aggressive non-verbal signals, even after errors or during challenging moments.'],
  ['Supports a play', 'Moves proactively off the ball to provide a passing option for a teammate or to cover a defensive space for a teammate.'],
  ['Performance consistency', 'Maintains the same high level of focus, effort, and technical execution throughout the entire game or practice session.'],
  ['Agility & coordination', 'Ability to change direction rapidly while running and performing soccer movements with balance and control.'],
  ['Foot Work', 'Quickness and precision of small movements of the feet, such as shuffling, hopping, or subtle adjustments around the ball.'],
  ['Endurance', 'The ability to sustain a high-intensity effort (running, sprinting) and technical quality for the full duration of the game.'],
  ['Reaction & Awareness', 'Speed in noticing changes in the game (e.g., a loose ball, an open teammate) and initiating the correct movement or action.'],
  ['Speed & explosion', "The player's top-end running speed and their ability to accelerate quickly from a standing start or a slow jog."],
  ['Ball control (receiving)', 'The ability to cushion or redirect a pass with the first touch, setting the ball up perfectly for the next pass, dribble, or shot.'],
  ['Dribbling w/ ball', 'Successfully advancing the ball and moving past defenders while maintaining close control and proper pace.'],
  ['Passing Ball', 'Delivers the ball accurately to a teammate with the correct pace, angle, and to the intended foot or space.'],
  ['Shooting Ball', 'Striking the ball accurately with power toward the goal.'],
  ['Trapping Ball', 'Bringing the ball to a complete and controlled stop from the air or the ground.'],
  ['Shielding the ball', 'Using the body to keep possession and physically block a defender from taking the ball away.'],
  ['Positioning w/ ball', 'Selecting the correct space to drive, dribble, or pass the ball, then protecting it from opponents by using the body and choosing the best direction to move.'],
  ['Positioning NO ball', 'Moving proactively off the ball into spaces that help the team, such as creating passing options or pulling defenders away.'],
  ['Defensive movement', 'Coordinated individual and team movement to close down space, pressure the opponent, and deny passing lanes.'],
  ['Offensive movement', 'Coordinated individual and team movement to create space, overload the opponent, and get into scoring positions.'],
  ['Defensive Counter', 'The speed and decisiveness in transitioning immediately from attack to defense upon losing possession of the ball.'],
  ['Offensive Counter', 'The speed and decisiveness in transitioning immediately from defense to attack upon winning possession of the ball.']
];

function sanitizeFilenamePart(str: string): string {
  return String(str || 'Unknown')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'Unknown';
}

function generateEvaluationPdfBuffer(
  ev: any,
  clubTarget: { mindsetAvg: number; physicalAvg: number; technicalAvg: number; tacticalAvg: number },
  allTeamTargets: any[],
  allEvaluations: any[],
  rosterMatch: any
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 36, autoFirstPage: true });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 36;
    const contentW = 540;

    let scores: Record<string, number> = {};
    try { if (ev.detailedScores) scores = JSON.parse(ev.detailedScores); } catch {}

    let parsedComments: any = {};
    try { if (ev.comments) parsedComments = JSON.parse(ev.comments); } catch {}
    const finalThoughts = parsedComments.finalCoachAssessment || '';

    const teamKey = (ev.team || '').toLowerCase();
    const manualTeamTarget = allTeamTargets.find((t: any) => t.teamName === teamKey);
    const sameTeamEvals = allEvaluations.filter((e: any) => (e.team || '').toLowerCase() === teamKey);

    const getTeamAvgDisplay = (field: 'mindsetAvg' | 'physicalAvg' | 'technicalAvg' | 'tacticalAvg') => {
      if (manualTeamTarget) return Number(manualTeamTarget[field]).toFixed(1);
      if (sameTeamEvals.length > 0) {
        const avg = sameTeamEvals.reduce((sum: number, item: any) => sum + Number(item[field] || 0), 0) / sameTeamEvals.length;
        return avg.toFixed(1);
      }
      return 'N/A';
    };

    const getTeamAvgNum = (field: 'mindsetAvg' | 'physicalAvg' | 'technicalAvg' | 'tacticalAvg') => {
      const disp = getTeamAvgDisplay(field);
      return disp === 'N/A' ? 3.0 : parseFloat(disp);
    };

    const drawCardHeader = (x: number, y: number, w: number, title: string) => {
      doc.save();
      doc.roundedRect(x, y, 6, 15, 2).fill('#000000');
      doc.fillColor('#000000').font('Helvetica-Bold').fontSize(12).text(title, x + 12, y + 1, { width: w - 12 });
      doc.moveTo(x, y + 20).lineTo(x + w, y + 20).lineWidth(1).strokeColor('#cbd5e1').stroke();
      doc.restore();
    };

    // ==================== PAGE 1: COVER PAGE ====================
    doc.fillColor('#000000').font('Helvetica-Bold').fontSize(24)
      .text('DYSC Player Evaluation', left, 56, { width: contentW, align: 'center' });

    let y = 115;
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#000000').text('The Four Pillars', left, y);
    doc.moveTo(left, y + 20).lineTo(left + contentW, y + 20).lineWidth(1.5).strokeColor('#000000').stroke();
    y += 32;

    const pillarBullets: Array<[string, string]> = [
      ['Mindset & Behavior: ', 'Punctuality, Coachability, Positivity, Decision making, Determination.'],
      ['Physical & Conditioning: ', 'Agility, Footwork, Endurance, Reaction, Speed.'],
      ['Technical Skills: ', 'Ball control, Dribbling, Passing, Shooting, Shielding.'],
      ['Tactical Awareness: ', 'Positioning, Defensive Movement, Offensive Movement, Countering.']
    ];
    for (const [label, desc] of pillarBullets) {
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#000000').text('\u2022  ' + label, left + 10, y, { continued: true, width: contentW - 10 });
      doc.font('Helvetica').text(desc);
      y += 26;
    }

    y += 28;
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#000000').text('Score Meaning Matrix', left, y);
    doc.moveTo(left, y + 20).lineTo(left + contentW, y + 20).lineWidth(1.5).strokeColor('#000000').stroke();
    y += 32;

    const matrixRows: Array<[string, string]> = [
      ['[ 1 ] Needs Work', 'Rarely demonstrates the skill. Needs significant focus and training in this area.'],
      ['[ 2 ] Satisfactory', 'Demonstrates the skill sometimes. Developing but inconsistent under pressure.'],
      ['[ 3 ] Good', 'Consistently demonstrates the skill in most situations with reasonable control.'],
      ['[ 4 ] Excellent', 'Mastered the skill. Executes flawlessly under high gametime pressure.']
    ];
    const col1W = 140;
    const col2W = contentW - col1W;
    matrixRows.forEach(([scoreLabel, desc], idx) => {
      const rowH = 42;
      if (idx % 2 === 0) {
        doc.rect(left, y, contentW, rowH).fill('#eeeeee');
      }
      doc.rect(left, y, col1W, rowH).lineWidth(0.75).strokeColor('#000000').stroke();
      doc.rect(left + col1W, y, col2W, rowH).lineWidth(0.75).strokeColor('#000000').stroke();
      doc.fillColor('#000000').font('Helvetica-Bold').fontSize(10).text(scoreLabel, left + 10, y + 14, { width: col1W - 20 });
      doc.fillColor('#000000').font('Helvetica').fontSize(10).text(desc, left + col1W + 10, y + 10, { width: col2W - 20 });
      y += rowH;
    });

    // ==================== PAGE 2: PLAYER INFO + SNAPSHOT ====================
    doc.addPage();
    const programText = rosterMatch?.program || 'DYSC';
    const parentEmails: string[] = Array.isArray(rosterMatch?.emails) ? rosterMatch.emails : [];
    const infoBoxH = parentEmails.length > 0 ? 148 : 114;

    doc.roundedRect(left, 36, contentW, infoBoxH, 8).lineWidth(0.75).strokeColor('#94a3b8').stroke();
    drawCardHeader(left + 12, 46, contentW - 24, 'Player Information');

    // Row 1: Program & Date
    const r1Y = 74;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#334155').text('Program', left + 12, r1Y);
    doc.roundedRect(left + 12, r1Y + 11, 340, 20, 4).lineWidth(0.5).strokeColor('#cbd5e1').stroke();
    doc.font('Helvetica').fontSize(9.5).fillColor('#000000').text(programText, left + 18, r1Y + 16, { width: 328 });

    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#334155').text('Date', left + 364, r1Y);
    doc.roundedRect(left + 364, r1Y + 11, 164, 20, 4).lineWidth(0.5).strokeColor('#cbd5e1').stroke();
    doc.font('Helvetica').fontSize(9.5).fillColor('#000000').text(ev.date || '-', left + 370, r1Y + 16, { width: 152 });

    // Row 2: Age/Division, Team, Player Name
    const r2Y = 110;
    const fieldW = 166;
    const fields: Array<[string, string]> = [
      ['Age/Division', ev.age || '-'],
      ['Team', ev.team || '-'],
      ['Player Name', ev.playerName || '-']
    ];
    fields.forEach(([lbl, val], idx) => {
      const fx = left + 12 + idx * (fieldW + 9);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#334155').text(lbl, fx, r2Y);
      doc.roundedRect(fx, r2Y + 11, fieldW, 20, 4).lineWidth(0.5).strokeColor('#cbd5e1').stroke();
      doc.font(idx === 2 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).fillColor('#000000')
        .text(val, fx + 6, r2Y + 16, { width: fieldW - 12, ellipsis: true, lineBreak: false });
    });

    if (parentEmails.length > 0) {
      const emY = 148;
      doc.roundedRect(left + 12, emY, contentW - 24, 26, 4).fillAndStroke('#f0fdf4', '#86efac');
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#15803d').text('PARENT EMAIL', left + 18, emY + 4);
      doc.font('Helvetica').fontSize(8.5).fillColor('#0f172a').text(parentEmails.join('  \u00b7  '), left + 18, emY + 14, { width: contentW - 36, ellipsis: true, lineBreak: false });
    }

    // Card 2: Player Performance Snapshot (fits cleanly under Player Information on Page 2)
    const snapY = 36 + infoBoxH + 14;
    const snapH = 472;
    doc.roundedRect(left, snapY, contentW, snapH, 8).lineWidth(0.75).strokeColor('#94a3b8').stroke();
    drawCardHeader(left + 12, snapY + 10, contentW - 24, 'Player Performance Snapshot');

    const tableX = left + 12;
    const tableW = contentW - 24;
    let ty = snapY + 38;
    const tCols = [tableW * 0.25, tableW * 0.25, tableW * 0.25, tableW * 0.25];
    const tHeaders = ['Pillar', 'Player Score', 'Team Avg', 'DYSC Avg'];

    doc.rect(tableX, ty, tableW, 24).fill('#f1f5f9');
    doc.moveTo(tableX, ty + 24).lineTo(tableX + tableW, ty + 24).lineWidth(1).strokeColor('#94a3b8').stroke();
    tHeaders.forEach((h, i) => {
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#000000')
        .text(h, tableX + i * tCols[i], ty + 7, { width: tCols[i], align: 'center' });
    });
    ty += 24;

    const snapRows: Array<{ label: string; player: number; teamDisp: string; teamNum: number; club: number }> = [
      { label: 'Mindset', player: Number(ev.mindsetAvg || 0), teamDisp: getTeamAvgDisplay('mindsetAvg'), teamNum: getTeamAvgNum('mindsetAvg'), club: Number(clubTarget.mindsetAvg || 3.0) },
      { label: 'Physical', player: Number(ev.physicalAvg || 0), teamDisp: getTeamAvgDisplay('physicalAvg'), teamNum: getTeamAvgNum('physicalAvg'), club: Number(clubTarget.physicalAvg || 3.0) },
      { label: 'Technical', player: Number(ev.technicalAvg || 0), teamDisp: getTeamAvgDisplay('technicalAvg'), teamNum: getTeamAvgNum('technicalAvg'), club: Number(clubTarget.technicalAvg || 3.0) },
      { label: 'Tactical', player: Number(ev.tacticalAvg || 0), teamDisp: getTeamAvgDisplay('tacticalAvg'), teamNum: getTeamAvgNum('tacticalAvg'), club: Number(clubTarget.tacticalAvg || 3.0) }
    ];

    snapRows.forEach((row, idx) => {
      const rh = 25;
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#000000').text(row.label, tableX, ty + 7, { width: tCols[0], align: 'center' });
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#000000').text(row.player.toFixed(1), tableX + tCols[0], ty + 6, { width: tCols[1], align: 'center' });
      doc.font('Helvetica').fontSize(9.5).fillColor('#000000').text(row.teamDisp, tableX + tCols[0] * 2, ty + 7, { width: tCols[2], align: 'center' });
      doc.font('Helvetica').fontSize(9.5).fillColor('#000000').text(row.club.toFixed(1), tableX + tCols[0] * 3, ty + 7, { width: tCols[3], align: 'center' });
      if (idx < snapRows.length - 1) {
        doc.moveTo(tableX, ty + rh).lineTo(tableX + tableW, ty + rh).lineWidth(0.5).strokeColor('#cbd5e1').stroke();
      }
      ty += rh;
    });
    doc.rect(tableX, snapY + 38, tableW, 24 + snapRows.length * 25).lineWidth(0.5).strokeColor('#cbd5e1').stroke();

    // Vector Radar Chart box
    const chartBoxW = 420;
    const chartBoxX = left + (contentW - chartBoxW) / 2;
    const chartBoxY = ty + 16;
    const chartBoxH = 278;
    doc.roundedRect(chartBoxX, chartBoxY, chartBoxW, chartBoxH, 8).lineWidth(0.6).strokeColor('#cbd5e1').stroke();

    const cx = chartBoxX + chartBoxW / 2;
    const cy = chartBoxY + 126;
    const maxR = 88;
    const angles = [-Math.PI / 2, 0, Math.PI / 2, Math.PI]; // Top=Mindset, Right=Physical, Bottom=Technical, Left=Tactical

    const ptAt = (axisIdx: number, val: number): [number, number] => {
      const clamped = Math.max(0, Math.min(4, val));
      const r = (clamped / 4) * maxR;
      return [cx + r * Math.cos(angles[axisIdx]), cy + r * Math.sin(angles[axisIdx])];
    };

    // Grid rings (1..4)
    doc.save();
    for (let level = 1; level <= 4; level++) {
      const pts = [0, 1, 2, 3].map(a => ptAt(a, level));
      doc.moveTo(pts[0][0], pts[0][1]);
      pts.slice(1).forEach(p => doc.lineTo(p[0], p[1]));
      doc.closePath().lineWidth(0.6).strokeColor('#cbd5e1').stroke();
    }
    // Axis lines
    for (let a = 0; a < 4; a++) {
      const p = ptAt(a, 4);
      doc.moveTo(cx, cy).lineTo(p[0], p[1]).lineWidth(0.6).strokeColor('#cbd5e1').stroke();
    }

    const drawSeries = (vals: number[], stroke: string, fill: string | null, fillAlpha: number, dashPattern?: [number, number]) => {
      const pts = vals.map((v, i) => ptAt(i, v));
      doc.save();
      if (fill) {
        doc.moveTo(pts[0][0], pts[0][1]);
        pts.slice(1).forEach(p => doc.lineTo(p[0], p[1]));
        doc.closePath().fillOpacity(fillAlpha).fillColor(fill).fill();
      }
      doc.fillOpacity(1).strokeOpacity(1).lineWidth(1.6).strokeColor(stroke);
      if (dashPattern) doc.dash(dashPattern[0], { space: dashPattern[1] });
      doc.moveTo(pts[0][0], pts[0][1]);
      pts.slice(1).forEach(p => doc.lineTo(p[0], p[1]));
      doc.closePath().stroke();
      doc.restore();
    };

    // Draw Club Avg (blue dotted), Team Avg (green dashed), Player Score (black filled)
    drawSeries(snapRows.map(r => r.club), '#3b82f6', null, 0, [3, 3]);
    drawSeries(snapRows.map(r => r.teamNum), '#22c55e', null, 0, [5, 4]);
    drawSeries(snapRows.map(r => r.player), '#000000', '#000000', 0.55);

    // Scale numbers aligned along the upper-right diamond rings (drawn above fills for crispness)
    for (let level = 1; level <= 4; level++) {
      const offset = (level / 4) * maxR * 0.5;
      const tx = cx + offset + 3;
      const ty2 = cy - offset - 8;
      doc.save();
      doc.roundedRect(tx - 2, ty2 - 1, 9, 9, 2).fillOpacity(0.85).fillColor('#ffffff').fill();
      doc.fillOpacity(1).font('Helvetica-Bold').fontSize(7).fillColor('#334155').text(String(level), tx, ty2);
      doc.restore();
    }

    // Axis labels
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000');
    doc.text('Mindset', cx - 40, cy - maxR - 18, { width: 80, align: 'center' });
    doc.text('Physical', cx + maxR + 10, cy - 6, { width: 70, align: 'left' });
    doc.text('Technical', cx - 45, cy + maxR + 7, { width: 90, align: 'center' });
    doc.text('Tactical', cx - maxR - 78, cy - 6, { width: 68, align: 'right' });

    // Legend inside chart box bottom
    const legendY = chartBoxY + chartBoxH - 24;
    const legendItems: Array<{ label: string; color: string; x: number }> = [
      { label: 'Club Avg', color: '#3b82f6', x: chartBoxX + 78 },
      { label: 'Player Score', color: '#000000', x: chartBoxX + 168 },
      { label: 'Team Avg', color: '#22c55e', x: chartBoxX + 272 }
    ];
    legendItems.forEach(item => {
      doc.rect(item.x, legendY + 1, 10, 8).fill(item.color);
      doc.font('Helvetica').fontSize(9.5).fillColor(item.color).text(item.label, item.x + 14, legendY);
    });
    doc.restore();

    // ==================== PAGE 3: THE 4 PILLARS (2x2 GRID) ====================
    doc.addPage();
    const cardW = 264;
    const gutter = 12;

    const drawPillarCard = (key: string, x: number, startY: number): number => {
      const pillar = PDF_PILLARS[key];
      const rowH = 19;
      const cardH = 38 + pillar.items.length * rowH + 8;
      doc.roundedRect(x, startY, cardW, cardH, 8).lineWidth(0.75).strokeColor('#94a3b8').stroke();
      drawCardHeader(x + 10, startY + 10, cardW - 20, pillar.title);

      let ry = startY + 36;
      pillar.items.forEach((metric, idx) => {
        const val = scores[metric];
        doc.font('Helvetica').fontSize(9).fillColor('#0f172a').text(metric, x + 12, ry + 3, { width: cardW - 56 });
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#000000').text(val ? `[ ${val} ]` : '[ - ]', x + cardW - 44, ry + 3, { width: 34, align: 'right' });
        if (idx < pillar.items.length - 1) {
          doc.save();
          doc.moveTo(x + 12, ry + rowH).lineTo(x + cardW - 12, ry + rowH).lineWidth(0.4).dash(2, { space: 2 }).strokeColor('#cbd5e1').stroke();
          doc.restore();
        }
        ry += rowH;
      });
      return startY + cardH;
    };

    const bottom1 = drawPillarCard('mindset', left, 36);
    const bottom2 = drawPillarCard('physical', left + cardW + gutter, 36);
    const row2Start = Math.max(bottom1, bottom2) + 14;
    drawPillarCard('technical', left, row2Start);
    drawPillarCard('tactical', left + cardW + gutter, row2Start);

    // ==================== PAGE 4: COACH FEEDBACK & TRAINING RESOURCES ====================
    doc.addPage();
    let fy = 40;
    doc.font('Helvetica-Bold').fontSize(16).fillColor('#000000').text('Coach Feedback & Training Resources', left, fy);
    doc.moveTo(left, fy + 22).lineTo(left + contentW, fy + 22).lineWidth(1.5).strokeColor('#000000').stroke();
    fy += 34;

    const pillarKeys: Array<{ key: string; name: string }> = [
      { key: 'mindset', name: 'Mindset' },
      { key: 'physical', name: 'Physical' },
      { key: 'technical', name: 'Technical' },
      { key: 'tactical', name: 'Tactical' }
    ];

    for (const p of pillarKeys) {
      const data = parsedComments[p.key];
      if (!data || !data.strength || String(data.strength).includes('-- Select')) continue;

      if (fy > 660) {
        doc.addPage();
        fy = 40;
      }

      doc.font('Helvetica-Bold').fontSize(11).fillColor('#000000').text(`${p.name} Pillar:`, left, fy);
      fy += 17;

      const growthText = data.growth && !String(data.growth).includes('-- Select') ? data.growth : 'Not selected.';
      const videoText = data.video && !String(data.video).includes('-- Work on your own') ? data.video : 'No assignment.';

      const lines: Array<[string, string]> = [
        ['Strength: ', String(data.strength)],
        ['Area for Growth: ', String(growthText)],
        ['Work on your own: ', String(videoText)]
      ];
      for (const [lbl, val] of lines) {
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(lbl, left, fy, { continued: true, width: contentW });
        doc.font('Helvetica').text(val, { width: contentW });
        fy = doc.y + 4;
      }

      fy += 6;
      doc.save();
      doc.moveTo(left, fy).lineTo(left + contentW, fy).lineWidth(0.6).dash(2, { space: 2 }).strokeColor('#cbd5e1').stroke();
      doc.restore();
      fy += 12;
    }

    if (finalThoughts) {
      if (fy > 660) { doc.addPage(); fy = 40; }
      fy += 6;
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#000000').text('Final Coach Assessment:', left, fy);
      fy += 16;
      doc.font('Helvetica-Oblique').fontSize(10).fillColor('#1e293b').text(`"${finalThoughts}"`, left, fy, { width: contentW });
      fy = doc.y + 10;
    }

    if (ev.coach) {
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#004b87').text(`\u2014 Evaluated by: ${ev.coach}`, left, fy);
    }

    // ==================== PAGE 5: GLOSSARY ====================
    doc.addPage();
    let gy = 36;
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#000000').text('Evaluation Definitions Glossary', left, gy);
    doc.moveTo(left, gy + 20).lineTo(left + contentW, gy + 20).lineWidth(1.5).strokeColor('#000000').stroke();
    gy += 28;

    const termColW = 135;
    const defColW = contentW - termColW - 8;
    for (const [term, def] of PDF_GLOSSARY) {
      const defH = doc.font('Helvetica').fontSize(7.8).heightOfString(def, { width: defColW });
      const rowH = Math.max(13, defH) + 6;
      if (gy + rowH > 756) {
        doc.addPage();
        gy = 36;
      }
      doc.font('Helvetica-Bold').fontSize(7.8).fillColor('#000000').text(term, left, gy, { width: termColW });
      doc.font('Helvetica').fontSize(7.8).fillColor('#1e293b').text(def, left + termColW + 8, gy, { width: defColW });
      gy += rowH - 2;
      doc.save();
      doc.moveTo(left, gy).lineTo(left + contentW, gy).lineWidth(0.35).dash(1.5, { space: 2 }).strokeColor('#cbd5e1').stroke();
      doc.restore();
      gy += 3;
    }

    doc.end();
  });
}

app.post('/api/evaluations/download', async (req, res) => {
  try {
    const { ids, all } = req.body || {};
    let selectedEvaluations: any[] = [];

    if (all === true) {
      selectedEvaluations = await prisma.evaluation.findMany({ orderBy: { createdAt: 'desc' } });
    } else if (Array.isArray(ids) && ids.length > 0) {
      const numericIds = ids.map((n: any) => parseInt(String(n), 10)).filter((n: number) => !isNaN(n));
      if (numericIds.length === 0) {
        return res.status(400).json({ error: 'No valid evaluation IDs provided.' });
      }
      selectedEvaluations = await prisma.evaluation.findMany({
        where: { id: { in: numericIds } },
        orderBy: { createdAt: 'desc' }
      });
    } else {
      return res.status(400).json({ error: 'Please select at least one evaluation to download.' });
    }

    if (selectedEvaluations.length === 0) {
      return res.status(404).json({ error: 'No matching evaluations found.' });
    }

    const [clubTargetRow, allTeamTargets, allEvaluations] = await Promise.all([
      prisma.clubTarget.findUnique({ where: { id: 1 } }),
      prisma.teamTarget.findMany(),
      prisma.evaluation.findMany()
    ]);

    const clubTarget = clubTargetRow || { mindsetAvg: 3.0, physicalAvg: 3.0, technicalAvg: 3.0, tacticalAvg: 3.0 };

    const buildFilename = (ev: any, usedNames?: Set<string>) => {
      const base = `DYSC_Eval_${sanitizeFilenamePart(ev.playerName)}_${sanitizeFilenamePart(ev.team)}_${sanitizeFilenamePart(ev.date)}`;
      let candidate = `${base}.pdf`;
      if (usedNames && usedNames.has(candidate)) {
        candidate = `${base}_${ev.id}.pdf`;
      }
      if (usedNames) usedNames.add(candidate);
      return candidate;
    };

    if (selectedEvaluations.length === 1) {
      const ev = selectedEvaluations[0];
      const rosterMatch = cache.find((r: any) => r.name === ev.playerName && r.team === ev.team);
      const pdfBuffer = await generateEvaluationPdfBuffer(ev, clubTarget, allTeamTargets, allEvaluations, rosterMatch);
      const filename = buildFilename(ev);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      return res.send(pdfBuffer);
    }

    const today = new Date().toISOString().split('T')[0];
    const zipFilename = `DYSC_Evaluations_${today}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('error', (err: any) => {
      console.error('ZIP Archive Error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to build ZIP archive.' });
    });
    archive.pipe(res);

    const usedNames = new Set<string>();
    for (const ev of selectedEvaluations) {
      const rosterMatch = cache.find((r: any) => r.name === ev.playerName && r.team === ev.team);
      const pdfBuffer = await generateEvaluationPdfBuffer(ev, clubTarget, allTeamTargets, allEvaluations, rosterMatch);
      const filename = buildFilename(ev, usedNames);
      archive.append(pdfBuffer, { name: filename });
    }

    await archive.finalize();
  } catch (error) {
    console.error('Download Evaluations Error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate evaluation download.' });
    }
  }
});

// Serve the React Frontend dynamically
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.join(__dirname, 'dist');

app.use(express.static(distPath));
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(distPath, 'index.html'));
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server API listening on port ${PORT}`);
});
