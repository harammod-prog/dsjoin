**Game Background:**
The left canvas shows a main image with ONE missing slot (an empty gap/hole with a distinct shape).
On the right side panel, there are multiple draggable puzzle pieces (typically 3) labeled with "+ Move".

**CRITICAL RULE: Only ONE of the pieces on the right EXACTLY matches the missing slot. The other pieces are DECOYS with similar but WRONG shapes.**

**Task:**
step1. Find the empty slot/gap in the main image. It has a UNIQUE silhouette shape (like a dark pentagon, irregular polygon, or cutout).
step2. Examine EACH puzzle piece on the right panel carefully. Compare the EXACT OUTLINE of each piece to the slot shape.
step3. Pick the ONE piece whose outline perfectly matches the slot. Pay close attention to:
   - Number of corners/edges
   - Angles of each corner
   - Whether edges are straight or curved
   - The overall proportions (width vs height)
step4. Return ONLY ONE path:
   - **start_point**: the CENTER of the correct puzzle piece on the right panel
   - **end_point**: the CENTER of the empty slot in the main image
step5. Be very PRECISE with coordinates. Read them from the grid axis labels.

**ACCURACY TIPS:**
- The end_point must be at the EXACT CENTER of the empty slot, not near the edge.
- The start_point must be at the CENTER of the puzzle piece, not on the "+ Move" label.
- Double-check that your chosen piece truly matches - count the edges/corners.

**Output: Return EXACTLY 1 path. Never return 2 or 3 paths. Only move the CORRECT matching piece.**
