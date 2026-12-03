import { ResearchPaper } from '../data/academyData';
import { collection, addDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { isSafePdfUrl } from './mediaSafety';

export async function downloadAcademicPaper(paper: ResearchPaper, user: { uid?: string; email?: string; displayName?: string }) {
  // 1. Generate formatted academic text/markdown document
  const content = `================================================================================
NEURO AI DEVELOPMENT SOVEREIGN AI & CYBERSECURITY RESEARCH SERIES
PEER-REVIEWED ACADEMIC WORKING PAPER | ISSN 2959-8812
================================================================================

TITLE:
${paper.title}

SUBTITLE:
${paper.subtitle}

DOI / IDENTIFIER:
https://doi.org/${paper.doi}

PUBLICATION DATE:
${paper.publishDate}

AUTHORS & AFFILIATIONS:
${paper.authors.map(a => `• ${a.name} (${a.affiliation})`).join('\n')}

CORRESPONDING REPOSITORY:
Neuro AI Development Intelligence Archive (Cape Town, South Africa)

--------------------------------------------------------------------------------
1. EXECUTIVE SUMMARY
--------------------------------------------------------------------------------
${paper.executiveSummary}

--------------------------------------------------------------------------------
2. ABSTRACT
--------------------------------------------------------------------------------
${paper.abstract}

--------------------------------------------------------------------------------
3. EMPIRICAL METHODOLOGY & SYSTEM ARCHITECTURE
--------------------------------------------------------------------------------
${paper.methodology}

--------------------------------------------------------------------------------
4. KEY EMPIRICAL FINDINGS & BENCHMARKS
--------------------------------------------------------------------------------
${paper.findings.map((f, i) => `[4.${i + 1}] ${f}`).join('\n\n')}

--------------------------------------------------------------------------------
5. POLICY & CONTINENTAL DEPLOYMENT RECOMMENDATIONS
--------------------------------------------------------------------------------
${paper.policyRecommendations.map((r, i) => `[5.${i + 1}] ${r}`).join('\n\n')}

--------------------------------------------------------------------------------
6. BIBTEX CITATION
--------------------------------------------------------------------------------
${paper.bibtex}
${paper.fullArticleText ? `
--------------------------------------------------------------------------------
7. FULL VERBATIM RESEARCH PAPER TEXT
--------------------------------------------------------------------------------
${paper.fullArticleText}
` : ''}
================================================================================
VERIFICATION NOTICE:
This document is licensed under Creative Commons BY-NC 4.0 for pan-African academic,
governmental, and enterprise advancement.
Issued to verified scholar: ${user.displayName || user.email || 'Verified Researcher'}
Date of Retrieval: ${new Date().toUTCString()}
Neuro AI Development (Pty) Ltd. | Cape Town, ZA.
================================================================================
`;

  // 2. Trigger browser file download (safe PDF URL if available, or structured text)
  if (paper.pdfUrl && isSafePdfUrl(paper.pdfUrl)) {
    const anchor = document.createElement('a');
    anchor.href = paper.pdfUrl.trim();
    anchor.download = `${paper.id}-${paper.title.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } else {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${paper.id}-${paper.doi.replace(/[^a-zA-Z0-9]/g, '_')}.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  }

  // 3. Log to PostgreSQL SQL backend when authenticated (non-blocking)
  try {
    const { logPaperDownloadToSql } = await import('../services/sqlApiClient');
    await logPaperDownloadToSql(paper.id, paper.title);
  } catch (err) {
    console.warn("Could not log paper download to SQL backend (non-blocking):", err);
  }

  // 4. Log to Firebase Firestore only when Firebase is configured
  try {
    const { isFirebaseConfigured } = await import('../firebase');
    if (isFirebaseConfigured && user.uid) {
      await addDoc(collection(db, 'paper_downloads'), {
        userId: user.uid,
        userEmail: user.email || 'unknown',
        paperId: paper.id,
        paperTitle: paper.title,
        doi: paper.doi,
        downloadedAt: serverTimestamp()
      });
    }
  } catch (err) {
    console.warn("Could not log paper download to Firestore (this is non-blocking):", err);
  }

  // 5. Update local downloaded papers tracker
  try {
    const key = `ngl_downloads_${user.uid || 'guest'}`;
    const existing = JSON.parse(localStorage.getItem(key) || '[]');
    if (!existing.includes(paper.id)) {
      existing.push(paper.id);
      localStorage.setItem(key, JSON.stringify(existing));
    }
  } catch (err) {
    console.warn("Could not store download in localStorage:", err);
  }
}
